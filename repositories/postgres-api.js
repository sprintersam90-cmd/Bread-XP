'use strict';

const crypto = require('node:crypto');
const { authenticateAccount, createPlayerAccount } = require('./accounts');
const { createSession, findSession, revokeSession } = require('./sessions');
const { getPlatformState } = require('./platform-state');
const { submitReferral, decideReferral, resolveReferralDispute } = require('./referrals');
const { getPool, withTransaction } = require('../db');
const { encryptSensitive, decryptSensitive, lookupHash, normalizePhone } = require('../security');

const COOKIE = 'bread_sid';
const clean = value => String(value ?? '').trim();

function readToken(req) {
  const item = String(req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='));
  return item ? decodeURIComponent(item.slice(COOKIE.length + 1)) : '';
}
function sendJson(res, status, value, extra = {}) {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...extra });
  res.end(JSON.stringify(value));
}
function setSessionCookie(res, token, maxAge = 43200) {
  res.setHeader('Set-Cookie', COOKIE + '=' + encodeURIComponent(token) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (['production','staging'].includes(process.env.NODE_ENV) ? '; Secure' : ''));
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw Object.assign(new Error('Request too large.'), { status:413 });
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw Object.assign(new Error('Invalid JSON request.'), { status:400 }); }
}
async function actor(req) {
  const token = readToken(req);
  return token ? findSession(token) : null;
}
function requireRole(user, allowed) {
  if (!user) throw Object.assign(new Error('Please sign in.'), { status:401 });
  if (!allowed.includes(user.role)) throw Object.assign(new Error('You do not have permission for this action.'), { status:403 });
  return user;
}

async function handlePostgresApi(req, res, url) {
  const route = url.pathname;
  const method = req.method;
  try {
    if (method === 'GET' && route === '/api/health') {
      await getPool().query('SELECT 1');
      return sendJson(res, 200, {ok:true, service:'Bread XP', storage:'postgres'});
    }
    if (method === 'GET' && route === '/api/health/db') {
      const result = await getPool().query('SELECT current_database() AS database, now() AS server_time');
      return sendJson(res, 200, { ok:true, database:result.rows[0].database, serverTime:result.rows[0].server_time, storage:'postgres' });
    }
    if (method === 'POST' && route === '/api/register') {
      const input = await readBody(req);
      const pause = await getPool().query("SELECT setting_value FROM system_settings WHERE setting_key='globalPause'");
      if (pause.rows[0]?.setting_value === true) throw Object.assign(new Error('Registration is temporarily paused.'), {status:423});
      const created = await createPlayerAccount(input);
      const session = await createSession(created.account.id);
      setSessionCookie(res, session.token);
      return sendJson(res, 201, {ok:true, playerId:created.player.id, otpRequiredInProduction:false});
    }
    if (method === 'POST' && route === '/api/login') {
      const input = await readBody(req);
      const user = await authenticateAccount(input.username, input.password);
      if (!user) throw Object.assign(new Error('Username or password is incorrect.'), {status:401});
      const session = await createSession(user.id);
      setSessionCookie(res, session.token);
      return sendJson(res, 200, {ok:true, user:{username:user.username, role:user.role}});
    }
    if (method === 'POST' && route === '/api/logout') {
      await revokeSession(readToken(req));
      setSessionCookie(res, '', 0);
      return sendJson(res, 200, {ok:true});
    }
    if (method === 'GET' && route === '/api/state') {
      const user = requireRole(await actor(req), ['player','founder','verification_admin','support_admin','finance_admin','distributor']);
      return sendJson(res, 200, await getPlatformState(user));
    }
    if (method === 'POST' && route === '/api/referrals') {
      const user = requireRole(await actor(req), ['distributor','founder']);
      const input = await readBody(req);
      const ambassadorLookup = clean(input.ambassadorId || input.referralCode);
      if (ambassadorLookup) {
        const found = await getPool().query(
          'SELECT id FROM players WHERE (id=$1 OR upper(referral_code)=upper($1)) AND status=$2 LIMIT 1',
          [ambassadorLookup, 'active']
        );
        input.ambassadorId = found.rows[0]?.id || '';
      }
      const result = await submitReferral(input, user);
      return sendJson(res, 201, {ok:true, referral:result, disputed:Boolean(result.disputed), disputeId:result.disputeGroupId || null});
    }
    const referralDecisionRoute = route.match(/^\/api\/referrals\/([^/]+)\/decision$/);
    if (method === 'POST' && referralDecisionRoute) {
      const user = requireRole(await actor(req), ['verification_admin','founder']);
      const input = await readBody(req);
      const result = await decideReferral(decodeURIComponent(referralDecisionRoute[1]), input.decision, input.note, user);
      return sendJson(res, 200, {ok:true, referral:result});
    }
    const referralDisputeRoute = route.match(/^\/api\/referrals\/([^/]+)\/resolve-dispute$/);
    if (method === 'POST' && referralDisputeRoute) {
      const user = requireRole(await actor(req), ['founder']);
      const input = await readBody(req);
      const result = await resolveReferralDispute(
        decodeURIComponent(referralDisputeRoute[1]), input.winnerReferralId, input.note, user
      );
      return sendJson(res, 200, {ok:true, resolution:result});
    }
    const inventoryRoute = route.match(/^\/api\/store\/admin\/products\/(\d+)\/inventory$/);
    if (method === 'POST' && inventoryRoute) {
      const user = requireRole(await actor(req), ['founder']);
      const productId = Number(inventoryRoute[1]);
      const input = await readBody(req);
      const onHand = Number(input.onHand);
      const pricePesewas = input.pricePesewas === undefined ? null : Number(input.pricePesewas);
      const isAvailable = input.isAvailable;
      if (!Number.isSafeInteger(onHand) || onHand < 0 || onHand > 1000000) {
        throw Object.assign(new Error('Stock quantity must be a whole number from 0 to 1,000,000.'), { status:400 });
      }
      if (pricePesewas !== null && (!Number.isSafeInteger(pricePesewas) || pricePesewas < 1 || pricePesewas > 100000000)) {
        throw Object.assign(new Error('Price must be a positive amount in pesewas.'), { status:400 });
      }
      if (typeof isAvailable !== 'boolean') {
        throw Object.assign(new Error('Choose whether this product should be available.'), { status:400 });
      }
      const updated = await withTransaction(async client => {
        const current = await client.query(
          'SELECT id, name, price_pesewas, is_available, on_hand, reserved FROM breadxp_v2.products WHERE id=$1 FOR UPDATE',
          [productId]
        );
        if (!current.rowCount) throw Object.assign(new Error('Product not found.'), { status:404 });
        const before = current.rows[0];
        const nextPrice = pricePesewas === null
          ? (before.price_pesewas === null ? null : Number(before.price_pesewas))
          : pricePesewas;
        if (onHand < Number(before.reserved)) {
          throw Object.assign(new Error('Stock cannot be lower than quantities already reserved for open orders.'), { status:409 });
        }
        if (isAvailable && (nextPrice === null || nextPrice < 1 || onHand - Number(before.reserved) < 1)) {
          throw Object.assign(new Error('Set a price and ensure at least one unreserved unit is in stock before making this product available.'), { status:409 });
        }
        const saved = await client.query(
          'UPDATE breadxp_v2.products SET on_hand=$2, price_pesewas=$3, is_available=$4 WHERE id=$1 RETURNING id, slug, name, price_pesewas, is_available, on_hand, reserved',
          [productId, onHand, nextPrice, isAvailable]
        );
        await client.query(
          `INSERT INTO breadxp_v2.audit_log (actor_account_id, action, entity_type, entity_id, details)
           VALUES (NULL,'STORE_INVENTORY_UPDATED','product',$1,$2::jsonb)`,
          [String(productId), JSON.stringify({
            actorId:String(user.id), actorRole:user.role,
            before:{pricePesewas:before.price_pesewas === null ? null : Number(before.price_pesewas),isAvailable:before.is_available,onHand:Number(before.on_hand),reserved:Number(before.reserved)},
            after:{pricePesewas:saved.rows[0].price_pesewas === null ? null : Number(saved.rows[0].price_pesewas),isAvailable:saved.rows[0].is_available,onHand:Number(saved.rows[0].on_hand),reserved:Number(saved.rows[0].reserved)}
          })]
        );
        return saved.rows[0];
      });
      return sendJson(res, 200, { ok:true, product:{
        id:Number(updated.id), slug:updated.slug, name:updated.name,
        pricePesewas:updated.price_pesewas === null ? null : Number(updated.price_pesewas),
        isAvailable:updated.is_available, onHand:Number(updated.on_hand), reserved:Number(updated.reserved),
        availableQuantity:Number(updated.on_hand)-Number(updated.reserved)
      }});
    }
    if (method === 'GET' && route === '/api/store/options') {
      const [zones, points] = await Promise.all([
        getPool().query('SELECT id, name, fee_pesewas FROM breadxp_v2.delivery_zones WHERE is_active=TRUE ORDER BY fee_pesewas,name'),
        getPool().query('SELECT id, name, location_description FROM breadxp_v2.collection_points WHERE is_active=TRUE ORDER BY name')
      ]);
      const rawPhone = normalizePhone(url.searchParams.get('phone') || '').replace(/\\+/g, '');
      const phone = rawPhone.length === 10 && rawPhone[0] === '0' ? '233' + rawPhone.slice(1) : rawPhone;
      let suggestedCollectionPoints = [];
      if (/^233\\d{9}$/.test(phone)) {
        const suggestions = await getPool().query(
          `SELECT id,suggested_name,location_description,fee_pesewas FROM breadxp_v2.collection_point_suggestions
            WHERE customer_phone_lookup_hash=$1 AND status='approved' ORDER BY created_at DESC`, [lookupHash(phone)]
        );
        suggestedCollectionPoints = suggestions.rows.map(row=>({id:Number(row.id),name:row.suggested_name,locationDescription:row.location_description,feePesewas:Number(row.fee_pesewas)}));
      }
      return sendJson(res,200,{
        deliveryZones:zones.rows.map(row=>({id:Number(row.id),name:row.name,feePesewas:Number(row.fee_pesewas)})),
        collectionPoints:points.rows.map(row=>({id:Number(row.id),name:row.name,locationDescription:row.location_description})),
        suggestedCollectionPoints,
        deliveryRounds:[{id:'morning',label:'Morning delivery'},{id:'evening',label:'Evening delivery'}]
      });
    }
    if (method === 'POST' && route === '/api/store/collection-suggestions') {
      const input=await readBody(req),customerName=clean(input.customerName);
      const rawPhone=normalizePhone(input.phone).replace(/\\+/g,'');
      const phone=rawPhone.length===10&&rawPhone[0]==='0'?'233'+rawPhone.slice(1):rawPhone;
      const suggestedName=clean(input.suggestedName),locationDescription=clean(input.locationDescription),deliveryRound=clean(input.deliveryRound);
      if(customerName.length<2||customerName.length>100||!/^233\\d{9}$/.test(phone)||suggestedName.length<2||locationDescription.length<5||!['morning','evening'].includes(deliveryRound))
        throw Object.assign(new Error('Enter your name, valid Ghanaian phone number, suggested point, directions and delivery round.'),{status:400});
      const saved=await getPool().query(
        `INSERT INTO breadxp_v2.collection_point_suggestions
         (customer_name,customer_phone_ciphertext,customer_phone_lookup_hash,suggested_name,location_description,delivery_round)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [customerName,encryptSensitive(phone),lookupHash(phone),suggestedName,locationDescription,deliveryRound]
      );
      await getPool().query(
        `INSERT INTO breadxp_v2.audit_log (actor_account_id,action,entity_type,entity_id,details)
         VALUES (NULL,'STORE_COLLECTION_POINT_SUGGESTED','collection_point_suggestion',$1,$2::jsonb)`,
        [String(saved.rows[0].id),JSON.stringify({deliveryRound})]
      );
      return sendJson(res,201,{ok:true,suggestion:{id:Number(saved.rows[0].id),status:'pending'}});
    }
    if (method === 'GET' && route === '/api/store/admin/collection-suggestions') {
      requireRole(await actor(req),['founder','operations_admin']);
      const result=await getPool().query(
        `SELECT id,customer_name,suggested_name,location_description,delivery_round,status,fee_pesewas,created_at
         FROM breadxp_v2.collection_point_suggestions ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,created_at DESC LIMIT 200`
      );
      return sendJson(res,200,{suggestions:result.rows.map(row=>({id:Number(row.id),customerName:row.customer_name,name:row.suggested_name,locationDescription:row.location_description,deliveryRound:row.delivery_round,status:row.status,feePesewas:row.fee_pesewas===null?null:Number(row.fee_pesewas),createdAt:row.created_at}))});
    }
    const suggestionReview=route.match(/^\/api\/store\/admin\/collection-suggestions\/(\d+)\/decision$/);
    if(method==='POST'&&suggestionReview){
      const user=requireRole(await actor(req),['founder','operations_admin']);
      const input=await readBody(req),decision=clean(input.decision),feePesewas=Number(input.feePesewas);
      if(!['approve','reject'].includes(decision)||(decision==='approve'&&(!Number.isSafeInteger(feePesewas)||feePesewas<0||feePesewas>10000000)))
        throw Object.assign(new Error('Choose approval or rejection and enter a valid fee in pesewas.'),{status:400});
      const result=await getPool().query(
        `UPDATE breadxp_v2.collection_point_suggestions SET status=$2,fee_pesewas=$3,reviewed_by=$4,reviewed_at=now()
         WHERE id=$1 AND status='pending' RETURNING id,status,fee_pesewas`,
        [Number(suggestionReview[1]),decision==='approve'?'approved':'rejected',decision==='approve'?feePesewas:null,String(user.id)]
      );
      if(!result.rowCount)throw Object.assign(new Error('Pending suggestion not found.'),{status:404});
      return sendJson(res,200,{ok:true,suggestion:{id:Number(result.rows[0].id),status:result.rows[0].status,feePesewas:result.rows[0].fee_pesewas===null?null:Number(result.rows[0].fee_pesewas)}});
    }
    if (method === 'POST' && route === '/api/store/orders') {
      const input = await readBody(req);
      const customerName = clean(input.customerName);
      const rawPhone = normalizePhone(input.phone).split('+').join('');
      const phone = rawPhone.length === 10 && rawPhone[0] === '0'
        ? '233' + rawPhone.slice(1)
        : rawPhone;
      const fulfilmentType = clean(input.fulfilmentType);
      const deliveryAddress = clean(input.deliveryAddress);
      const deliveryZoneId = input.deliveryZoneId ? Number(input.deliveryZoneId) : null;
      const collectionPointId = input.collectionPointId ? Number(input.collectionPointId) : null;
      const collectionSuggestionId = input.collectionSuggestionId ? Number(input.collectionSuggestionId) : null;
      const deliveryRound = clean(input.deliveryRound);
      if (!['morning','evening'].includes(deliveryRound)) throw Object.assign(new Error('Choose a morning or evening delivery round.'),{status:400});
      if (collectionSuggestionId !== null && (!Number.isSafeInteger(collectionSuggestionId)||collectionSuggestionId<1)) throw Object.assign(new Error('Choose a valid suggested collection point.'),{status:400});
      if (deliveryZoneId !== null && (!Number.isSafeInteger(deliveryZoneId) || deliveryZoneId < 1)) {
        throw Object.assign(new Error('Choose a valid delivery area.'), { status:400 });
      }
      if (collectionPointId !== null && (!Number.isSafeInteger(collectionPointId) || collectionPointId < 1)) {
        throw Object.assign(new Error('Choose a valid collection point.'), { status:400 });
      }
      const paymentMethod = clean(input.paymentMethod);
      if (customerName.length < 2 || customerName.length > 100) {
        throw Object.assign(new Error('Enter your name (2 to 100 characters).'), { status:400 });
      }
      if (phone.length !== 12 || !phone.startsWith('233') || [...phone].some(char => char < '0' || char > '9')) {
        throw Object.assign(new Error('Enter a valid Ghanaian phone number.'), { status:400 });
      }
      if (!['delivery','collection'].includes(fulfilmentType)) {
        throw Object.assign(new Error('Choose delivery or collection.'), { status:400 });
      }
      if (fulfilmentType === 'delivery' && deliveryAddress.length < 5) {
        throw Object.assign(new Error('Enter a delivery address or a clear campus/hostel landmark.'), { status:400 });
      }
      if (fulfilmentType === 'collection' && Boolean(collectionPointId) === Boolean(collectionSuggestionId)) throw Object.assign(new Error('Choose one official collection point or one approved suggested point.'),{status:400});
      if (fulfilmentType === 'delivery' && (collectionPointId || collectionSuggestionId)) throw Object.assign(new Error('Do not select a collection point for doorstep delivery.'),{status:400});
      if (!['momo','cash'].includes(paymentMethod)) {
        throw Object.assign(new Error('Choose Mobile Money or cash.'), { status:400 });
      }
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 20) {
        throw Object.assign(new Error('Your cart must contain between 1 and 20 different products.'), { status:400 });
      }
      const quantities = new Map();
      for (const item of input.items) {
        const productId = Number(item.productId);
        const quantity = Number(item.quantity);
        if (!Number.isSafeInteger(productId) || productId < 1 || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
          throw Object.assign(new Error('One or more cart quantities are invalid.'), { status:400 });
        }
        quantities.set(productId, (quantities.get(productId) || 0) + quantity);
      }
      if (quantities.size !== input.items.length) {
        throw Object.assign(new Error('Remove duplicate product lines and try again.'), { status:400 });
      }
      const phoneHash = lookupHash(phone);
      const phoneCiphertext = encryptSensitive(phone);
      const result = await withTransaction(async client => {
        let zone = null;
        let point = null;
        let suggestedPoint = null;
        if (fulfilmentType === 'delivery' && !deliveryZoneId) {
          const activeZones = await client.query(
            'SELECT EXISTS(SELECT 1 FROM breadxp_v2.delivery_zones WHERE is_active=TRUE) AS configured'
          );
          if (activeZones.rows[0].configured) {
            throw Object.assign(new Error('Choose your delivery area.'), { status:400 });
          }
        }
        if (fulfilmentType === 'delivery' && deliveryZoneId) {
          const found = await client.query(
            'SELECT id, fee_pesewas FROM breadxp_v2.delivery_zones WHERE id=$1 AND is_active=TRUE FOR SHARE',
            [deliveryZoneId]
          );
          if (!found.rowCount) throw Object.assign(new Error('That delivery area is no longer available.'), { status:409 });
          zone = found.rows[0];
        }
        if (fulfilmentType === 'collection' && collectionPointId) {
          const found=await client.query('SELECT id FROM breadxp_v2.collection_points WHERE id=$1 AND is_active=TRUE FOR SHARE',[collectionPointId]);
          if(!found.rowCount)throw Object.assign(new Error('That collection point is no longer available.'),{status:409});
          point=found.rows[0];
        }
        if (fulfilmentType === 'collection' && collectionSuggestionId) {
          const found=await client.query(
            `SELECT id,suggested_name,location_description,fee_pesewas FROM breadxp_v2.collection_point_suggestions
             WHERE id=$1 AND customer_phone_lookup_hash=$2 AND status='approved' FOR SHARE`,
            [collectionSuggestionId,phoneHash]
          );
          if(!found.rowCount)throw Object.assign(new Error('This suggested point is not approved for this phone number yet.'),{status:409});
          suggestedPoint=found.rows[0];
        }
        const productIds = [...quantities.keys()].sort((a,b) => a-b);
        const locked = await client.query(
          `SELECT id, slug, name, price_pesewas, is_available, on_hand, reserved
             FROM breadxp_v2.products
            WHERE id = ANY($1::bigint[])
            ORDER BY id
            FOR UPDATE`,
          [productIds]
        );
        if (locked.rowCount !== productIds.length) {
          throw Object.assign(new Error('One or more products are no longer on the menu.'), { status:409 });
        }
        const items = [];
        let subtotal = 0;
        for (const product of locked.rows) {
          const quantity = quantities.get(Number(product.id));
          const available = Number(product.on_hand) - Number(product.reserved);
          if (!product.is_available || product.price_pesewas === null || available < quantity) {
            throw Object.assign(new Error(product.name + ' is currently unavailable in the requested quantity.'), { status:409 });
          }
          const unitPrice = Number(product.price_pesewas);
          const lineTotal = unitPrice * quantity;
          if (!Number.isSafeInteger(lineTotal) || !Number.isSafeInteger(subtotal + lineTotal)) {
            throw Object.assign(new Error('The cart total is too large.'), { status:400 });
          }
          subtotal += lineTotal;
          items.push({ productId:Number(product.id), name:product.name, unitPrice, quantity, lineTotal });
        }
        // Serialize first-order checks for this customer so two simultaneous checkouts
        // cannot both be marked as the customer's first purchase.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [phoneHash]);
        const previous = await client.query(
          `SELECT EXISTS(
             SELECT 1 FROM breadxp_v2.orders
              WHERE customer_phone_lookup_hash=$1
                AND fulfilment_status <> 'cancelled'
           ) AS has_previous_order`,
          [phoneHash]
        );
        const deliveryFee = zone ? Number(zone.fee_pesewas) : suggestedPoint ? Number(suggestedPoint.fee_pesewas) : 0;
        const total = subtotal + deliveryFee;
        const needsReview = fulfilmentType === 'delivery' && !zone;
        const orderCode = 'BW-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + crypto.randomBytes(6).toString('hex').toUpperCase();
        const inserted = await client.query(
          `INSERT INTO breadxp_v2.orders
             (order_code,account_id,customer_name,customer_phone_ciphertext,customer_phone_lookup_hash,
              fulfilment_type,delivery_zone_id,delivery_address,collection_point_id,collection_suggestion_id,
              suggested_collection_location,delivery_round,quote_status,payment_method,payment_status,
              fulfilment_status,subtotal_pesewas,delivery_fee_pesewas,total_pesewas,first_purchase_eligible,updated_at)
           VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',$14,$15,$16,$17,$18,now())
           RETURNING id,order_code,fulfilment_status,payment_status`,
          [orderCode,customerName,phoneCiphertext,phoneHash,fulfilmentType,zone?.id||null,
           fulfilmentType==='delivery'?deliveryAddress:null,point?.id||null,suggestedPoint?.id||null,
           suggestedPoint?suggestedPoint.suggested_name+' — '+suggestedPoint.location_description:null,
           deliveryRound,suggestedPoint?'accepted':'not_required',paymentMethod,
           needsReview?'under_review':'placed',subtotal,deliveryFee,total,!previous.rows[0].has_previous_order]
        );
        const order = inserted.rows[0];
        for (const item of items) {
          await client.query(
            `INSERT INTO breadxp_v2.order_items
               (order_id, product_id, product_name_snapshot, unit_price_pesewas, quantity, line_total_pesewas)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [order.id, item.productId, item.name, item.unitPrice, item.quantity, item.lineTotal]
          );
          await client.query(
            'UPDATE breadxp_v2.products SET reserved=reserved+$2 WHERE id=$1',
            [item.productId, item.quantity]
          );
        }
        await client.query(
          `INSERT INTO breadxp_v2.payment_records (order_id, method, status, amount_pesewas)
           VALUES ($1,$2,'pending',$3)`,
          [order.id, paymentMethod, total]
        );
        await client.query(
          `INSERT INTO breadxp_v2.audit_log (actor_account_id, action, entity_type, entity_id, details)
           VALUES (NULL,'STORE_ORDER_PLACED','order',$1,$2::jsonb)`,
          [String(order.id), JSON.stringify({
            orderCode, fulfilmentType, deliveryRound, paymentMethod, itemCount:items.length,
            collectionPointId:point?.id||null, collectionSuggestionId:suggestedPoint?.id||null,
            quantities:items.map(item => ({productId:item.productId,quantity:item.quantity})),
            subtotalPesewas:subtotal, deliveryFeePesewas:deliveryFee,
            deliveryFeePending:needsReview, totalPesewas:total,
            firstPurchaseEligible:!previous.rows[0].has_previous_order
          })]
        );
        return {
          orderCode:order.order_code,
          fulfilmentStatus:order.fulfilment_status,
          paymentStatus:order.payment_status,
          subtotalPesewas:subtotal,
          deliveryFeePesewas:deliveryFee,
          deliveryFeePending:needsReview,
          deliveryRound,
          collectionLocation:suggestedPoint?suggestedPoint.suggested_name:point?'Official collection point':null,
          totalPesewas:total,
          itemCount:items.length
        };
      });
      return sendJson(res, 201, { ok:true, order:result });
    }
    if (method === 'GET' && route === '/api/store/admin/orders') {
      const user = requireRole(await actor(req), ['founder','finance_admin']);
      const status = clean(url.searchParams.get('status') || '');
      const round = clean(url.searchParams.get('round') || '');
      const allowedStatuses = ['placed','under_review','preparing','ready','out_for_delivery','delivered','collected','cancelled'];
      if (status && !allowedStatuses.includes(status)) throw Object.assign(new Error('Invalid order status filter.'),{status:400});
      if (round && !['morning','evening'].includes(round)) throw Object.assign(new Error('Invalid delivery round filter.'),{status:400});
      const result = await getPool().query(
        `SELECT o.id,o.order_code,o.customer_name,o.customer_phone_ciphertext,o.fulfilment_type,
                o.delivery_address,o.delivery_round,o.fulfilment_status,o.payment_method,o.payment_status,
                o.subtotal_pesewas,o.delivery_fee_pesewas,o.total_pesewas,o.quote_status,o.created_at,
                z.name AS zone_name,cp.name AS collection_point_name,o.suggested_collection_location,
                COALESCE(items.lines,'[]'::json) AS items,
                pr.provider_reference
           FROM breadxp_v2.orders o
           LEFT JOIN breadxp_v2.delivery_zones z ON z.id=o.delivery_zone_id
           LEFT JOIN breadxp_v2.collection_points cp ON cp.id=o.collection_point_id
           LEFT JOIN LATERAL (
             SELECT json_agg(json_build_object('name',oi.product_name_snapshot,'quantity',oi.quantity,
                      'unitPricePesewas',oi.unit_price_pesewas,'lineTotalPesewas',oi.line_total_pesewas)
                      ORDER BY oi.id) AS lines
               FROM breadxp_v2.order_items oi WHERE oi.order_id=o.id
           ) items ON TRUE
           LEFT JOIN LATERAL (
             SELECT provider_reference FROM breadxp_v2.payment_records
              WHERE order_id=o.id ORDER BY created_at DESC,id DESC LIMIT 1
           ) pr ON TRUE
          WHERE ($1='' OR o.fulfilment_status=$1)
            AND ($2='' OR o.delivery_round=$2)
          ORDER BY CASE o.fulfilment_status WHEN 'under_review' THEN 0 WHEN 'placed' THEN 1 WHEN 'preparing' THEN 2 WHEN 'ready' THEN 3 WHEN 'out_for_delivery' THEN 4 ELSE 5 END,
                   o.created_at ASC
          LIMIT 250`, [status,round]
      );
      return sendJson(res,200,{orders:result.rows.map(row=>({
        id:Number(row.id),orderCode:row.order_code,customerName:row.customer_name,
        phone:decryptSensitive(row.customer_phone_ciphertext),fulfilmentType:row.fulfilment_type,
        deliveryAddress:row.delivery_address,deliveryRound:row.delivery_round,
        deliveryZone:row.zone_name,collectionPoint:row.collection_point_name||row.suggested_collection_location,
        fulfilmentStatus:row.fulfilment_status,paymentMethod:row.payment_method,
        paymentStatus:row.payment_status,quoteStatus:row.quote_status,
        subtotalPesewas:Number(row.subtotal_pesewas),deliveryFeePesewas:Number(row.delivery_fee_pesewas),
        totalPesewas:Number(row.total_pesewas),items:row.items,providerReference:row.provider_reference,
        createdAt:row.created_at
      }))});
    }
    const orderStatusRoute = route.match(/^\/api\/store\/admin\/orders\/(\d+)\/status$/);
    if (method === 'POST' && orderStatusRoute) {
      const user = requireRole(await actor(req), ['founder']);
      const input = await readBody(req), nextStatus = clean(input.status);
      const allowed = ['placed','under_review','preparing','ready','out_for_delivery','delivered','collected','cancelled'];
      if (!allowed.includes(nextStatus)) throw Object.assign(new Error('Choose a valid order status.'),{status:400});
      const result = await withTransaction(async client => {
        const found = await client.query('SELECT id,fulfilment_type,fulfilment_status,payment_status FROM breadxp_v2.orders WHERE id=$1 FOR UPDATE',[Number(orderStatusRoute[1])]);
        if (!found.rowCount) throw Object.assign(new Error('Order not found.'),{status:404});
        const order = found.rows[0], current = order.fulfilment_status;
        if (current === nextStatus) return {id:Number(order.id),status:current,unchanged:true};
        const transitions = {
          placed:['preparing','cancelled','under_review'],
          under_review:['placed','cancelled'],
          preparing:['ready','cancelled'],
          ready:order.fulfilment_type==='delivery'?['out_for_delivery','cancelled']:['collected','cancelled'],
          out_for_delivery:['delivered','cancelled']
        };
        if (!(transitions[current]||[]).includes(nextStatus)) throw Object.assign(new Error('That order status change is not allowed.'),{status:409});
        if (['delivered','collected'].includes(nextStatus) && order.payment_status!=='confirmed') throw Object.assign(new Error('Confirm payment before completing this order.'),{status:409});
        if (['delivered','collected'].includes(nextStatus)) {
          const lines=await client.query('SELECT product_id,quantity FROM breadxp_v2.order_items WHERE order_id=$1',[order.id]);
          for (const line of lines.rows) {
            const updated=await client.query(
              'UPDATE breadxp_v2.products SET on_hand=on_hand-$2,reserved=reserved-$2 WHERE id=$1 AND on_hand >= $2 AND reserved >= $2 RETURNING id',
              [line.product_id,line.quantity]
            );
            if (!updated.rowCount) throw Object.assign(new Error('Stock reservation is inconsistent. Order completion was stopped for review.'),{status:409});
          }
        } else if (nextStatus==='cancelled') {
          const lines=await client.query('SELECT product_id,quantity FROM breadxp_v2.order_items WHERE order_id=$1',[order.id]);
          for (const line of lines.rows) {
            const updated=await client.query('UPDATE breadxp_v2.products SET reserved=GREATEST(reserved-$2,0) WHERE id=$1 RETURNING id',[line.product_id,line.quantity]);
            if (!updated.rowCount) throw Object.assign(new Error('Product record is missing; cancellation was stopped.'),{status:409});
          }
        }
        await client.query('UPDATE breadxp_v2.orders SET fulfilment_status=$2,updated_at=now() WHERE id=$1',[order.id,nextStatus]);
        await client.query(
          `INSERT INTO breadxp_v2.audit_log(actor_account_id,action,entity_type,entity_id,details)
           VALUES(NULL,'STORE_ORDER_STATUS_CHANGED','order',$1,$2::jsonb)`,
          [String(order.id),JSON.stringify({from:current,to:nextStatus,actor:user.username})]
        );
        return {id:Number(order.id),status:nextStatus};
      });
      return sendJson(res,200,{ok:true,order:result});
    }
    const orderPaymentRoute = route.match(/^\/api\/store\/admin\/orders\/(\d+)\/payment$/);
    if (method === 'POST' && orderPaymentRoute) {
      const user = requireRole(await actor(req), ['founder','finance_admin']);
      const input=await readBody(req), paymentStatus=clean(input.status);
      const reference=clean(input.providerReference);
      if (!['confirmed','failed'].includes(paymentStatus)) throw Object.assign(new Error('Payment can only be confirmed or marked failed.'),{status:400});
      const result=await withTransaction(async client=>{
        const found=await client.query('SELECT id,fulfilment_status FROM breadxp_v2.orders WHERE id=$1 FOR UPDATE',[Number(orderPaymentRoute[1])]);
        if(!found.rowCount)throw Object.assign(new Error('Order not found.'),{status:404});
        if(found.rows[0].fulfilment_status==='cancelled'&&paymentStatus==='confirmed')throw Object.assign(new Error('A cancelled order cannot be marked as paid.'),{status:409});
        const record=await client.query('SELECT id FROM breadxp_v2.payment_records WHERE order_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE',[found.rows[0].id]);
        if(!record.rowCount)throw Object.assign(new Error('Payment record not found.'),{status:409});
        await client.query(
          'UPDATE breadxp_v2.payment_records SET status=$2,provider_reference=NULLIF($3,\'\'),verified_by=$4,verified_at=now() WHERE id=$1',
          [record.rows[0].id,paymentStatus,reference,user.username]
        );
        await client.query(
          'UPDATE breadxp_v2.orders SET payment_status=$2,payment_verified_at=now(),payment_verified_by=$3,updated_at=now() WHERE id=$1',
          [found.rows[0].id,paymentStatus,user.username]
        );
        await client.query(
          `INSERT INTO breadxp_v2.audit_log(actor_account_id,action,entity_type,entity_id,details)
           VALUES(NULL,'STORE_ORDER_PAYMENT_REVIEWED','order',$1,$2::jsonb)`,
          [String(found.rows[0].id),JSON.stringify({status:paymentStatus,providerReference:reference||null,actor:user.username})]
        );
        return {id:Number(found.rows[0].id),paymentStatus};
      });
      return sendJson(res,200,{ok:true,order:result});
    }
    if (method === 'GET' && route === '/api/store/products') {
      const result = await getPool().query(`
        SELECT id, slug, name, description, image_url,
               price_pesewas, is_available,
               GREATEST(on_hand - reserved, 0)::int AS available_quantity
          FROM breadxp_v2.products
         ORDER BY name ASC, id ASC
      `);
      return sendJson(res, 200, {
        products: result.rows.map(row => ({
          id: Number(row.id),
          slug: row.slug,
          name: row.name,
          description: row.description,
          imageUrl: row.image_url,
          pricePesewas: row.price_pesewas === null ? null : Number(row.price_pesewas),
          isAvailable: row.is_available && Number(row.available_quantity) > 0,
          availableQuantity: Number(row.available_quantity)
        }))
      });
    }
    if (method === 'GET' && route === '/api/public') {
      const [season, players, verified] = await Promise.all([
        getPool().query("SELECT * FROM seasons WHERE status='active' LIMIT 1"),
        getPool().query("SELECT COUNT(*)::int AS count FROM players"),
        getPool().query("SELECT COUNT(*)::int AS count FROM referral_submissions WHERE status='verified'")
      ]);
      const board = await getPool().query(`
        SELECT p.id, CASE WHEN p.show_first_name THEN p.first_name ELSE 'Anonymous' END AS "firstName",
               p.gaming_username AS username, p.campus, p.referral_code AS "referralCode",
               COALESCE(ss.seasonal_xp,0)::int AS "seasonalXP",
               COALESCE(x.lifetime_xp,0)::int AS "lifetimeXP",
               COALESCE(ss.verified_referrals,0)::int AS "verifiedReferrals"
          FROM players p
          LEFT JOIN player_season_stats ss ON ss.player_id=p.id AND ss.season_id=(SELECT id FROM seasons WHERE status='active' LIMIT 1)
          LEFT JOIN LATERAL (SELECT SUM(amount) AS lifetime_xp FROM xp_transactions WHERE player_id=p.id) x ON TRUE
         WHERE p.status='active' ORDER BY "seasonalXP" DESC LIMIT 10`);
      return sendJson(res, 200, {season:season.rows[0]||null, players:players.rows[0].count, verified:verified.rows[0].count, leaderboard:board.rows, ranks:[{name:'Rookie',min:0},{name:'Veteran',min:500},{name:'Master',min:1000},{name:'Grandmaster',min:2000},{name:'Mythic',min:3000}]});
    }
    if (route.startsWith('/api/')) {
      // Do not fall through to the JSON prototype: no PostgreSQL session may mutate JSON data.
      return sendJson(res, 501, {error:'This operation is not yet available on the PostgreSQL backend.'});
    }
    return false;
  } catch (error) {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error('PostgreSQL API error:', error.message);
    return sendJson(res, status, {error:status >= 500 ? 'The request could not be completed. Please try again.' : error.message});
  }
}

module.exports = { handlePostgresApi };
