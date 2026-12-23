'use strict';

const crypto = require('node:crypto');
const { authenticateAccount, createPlayerAccount } = require('./accounts');
const { createSession, findSession, revokeSession } = require('./sessions');
const { getPlatformState } = require('./platform-state');
const { submitReferral, decideReferral, resolveReferralDispute } = require('./referrals');
const { getPool, withTransaction } = require('../db');
const { encryptSensitive, decryptSensitive, lookupHash, normalizePhone, passwordHash } = require('../security');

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
      const rawPhone = normalizePhone(url.searchParams.get('phone') || '').split('+').join('');
      const phone = rawPhone.length === 10 && rawPhone[0] === '0' ? '233' + rawPhone.slice(1) : rawPhone;
      let suggestedCollectionPoints = [];
      if (phone.length === 12 && phone.startsWith('233') && [...phone].every(char => char >= '0' && char <= '9')) {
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
      const rawPhone=normalizePhone(input.phone).split('+').join('');
      const phone=rawPhone.length===10&&rawPhone[0]==='0'?'233'+rawPhone.slice(1):rawPhone;
      const suggestedName=clean(input.suggestedName),locationDescription=clean(input.locationDescription),deliveryRound=clean(input.deliveryRound);
      if(customerName.length<2||customerName.length>100||!(phone.length===12&&phone.startsWith('233')&&[...phone].every(char=>char>='0'&&char<='9'))||suggestedName.length<2||locationDescription.length<5||!['morning','evening'].includes(deliveryRound))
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

    if (method === 'POST' && route === '/api/founder/pause') {
      const user=requireRole(await actor(req),['founder']),input=await readBody(req),paused=Boolean(input.paused);
      await withTransaction(async client=>{
        await client.query("INSERT INTO system_settings(setting_key,setting_value,changed_by) VALUES('globalPause',$1::jsonb,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,effective_at=now(),changed_by=EXCLUDED.changed_by",[JSON.stringify(paused),user.id]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,$4,'programme','globalPause',$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,paused?'GLOBAL_PAUSE_ENABLED':'GLOBAL_PAUSE_DISABLED',JSON.stringify({paused})]);
      });
      return sendJson(res,200,{ok:true,paused});
    }
    const playerStatusRoute=route.match(/^\/api\/player\/([^/]+)\/status$/);
    if(method==='POST'&&playerStatusRoute){
      const user=requireRole(await actor(req),['support_admin','founder']),playerId=decodeURIComponent(playerStatusRoute[1]),input=await readBody(req),next=clean(input.status),reason=clean(input.reason),permanent=Boolean(input.permanent);
      if(!['active','suspended'].includes(next))throw Object.assign(new Error('Invalid player status.'),{status:400});
      if(permanent&&user.role!=='founder')throw Object.assign(new Error('Only the Founder can permanently ban a player.'),{status:403});
      if(next==='suspended'&&reason.length<5)throw Object.assign(new Error('Record a clear reason of at least five characters.'),{status:400});
      const player=await withTransaction(async client=>{
        const p=await client.query('SELECT id,status FROM players WHERE id=$1 FOR UPDATE',[playerId]);
        if(!p.rowCount)throw Object.assign(new Error('Player not found.'),{status:404});
        if(next==='suspended'){
          if(p.rows[0].status!=='active')throw Object.assign(new Error('Only an active player can be suspended.'),{status:409});
          const status=permanent?'permanently_banned':'suspended';
          await client.query('UPDATE players SET status=$2,updated_at=now() WHERE id=$1',[playerId,status]);
          const sid='SUS_'+crypto.randomBytes(8).toString('hex');
          await client.query('INSERT INTO suspensions(id,player_id,reason,is_permanent,suspended_by,appeal_deadline) VALUES($1,$2,$3,$4,$5,now()+interval \'7 days\')',[sid,playerId,reason,permanent,user.id]);
          await client.query('INSERT INTO notifications(id,player_id,channel,category,message) VALUES($1,$2,\'in_app\',\'suspension\',$3)',['N_'+crypto.randomBytes(8).toString('hex'),playerId,permanent?'Your account has been permanently banned by the Founder.':'Your account has been suspended. You may appeal within seven days. Reason: '+reason]);
          await client.query('INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,$4,\'player\',$5,$6::jsonb)',['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,permanent?'PLAYER_PERMANENTLY_BANNED':'PLAYER_SUSPENDED',playerId,JSON.stringify({reason,suspensionId:sid})]);
          return {id:playerId,status};
        }
        if(p.rows[0].status==='permanently_banned')throw Object.assign(new Error('A permanent ban cannot be lifted through ordinary reactivation.'),{status:403});
        if(p.rows[0].status!=='suspended')throw Object.assign(new Error('Player is not suspended.'),{status:409});
        await client.query('UPDATE suspensions SET lifted_at=now(),lifted_by=$2 WHERE player_id=$1 AND lifted_at IS NULL',[playerId,user.id]);
        await client.query("UPDATE players SET status='active',updated_at=now() WHERE id=$1",[playerId]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'PLAYER_REACTIVATED','player',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,playerId,JSON.stringify({reason})]);
        return {id:playerId,status:'active'};
      });
      return sendJson(res,200,{ok:true,player});
    }
    if(method==='POST'&&route==='/api/appeals'){
      const user=requireRole(await actor(req),['player']),input=await readBody(req),statement=clean(input.reason);
      if(statement.length<10||statement.length>5000)throw Object.assign(new Error('Your appeal must contain between 10 and 5,000 characters.'),{status:400});
      const appeal=await withTransaction(async client=>{
        const p=await client.query('SELECT id,status FROM players WHERE id=$1 FOR UPDATE',[user.playerId]);
        if(!p.rowCount||p.rows[0].status!=='suspended')throw Object.assign(new Error('There is no temporary suspension to appeal.'),{status:400});
        const sus=await client.query('SELECT id,appeal_deadline FROM suspensions WHERE player_id=$1 AND lifted_at IS NULL AND is_permanent=FALSE ORDER BY suspended_at DESC LIMIT 1 FOR UPDATE',[user.playerId]);
        if(!sus.rowCount||new Date(sus.rows[0].appeal_deadline).getTime()<Date.now())throw Object.assign(new Error('The seven-day appeal window is unavailable or has closed.'),{status:403});
        const pending=await client.query("SELECT id FROM suspension_appeals WHERE suspension_id=$1 AND status='pending'",[sus.rows[0].id]);
        if(pending.rowCount)throw Object.assign(new Error('An appeal is already awaiting review.'),{status:409});
        const id='APL_'+crypto.randomBytes(8).toString('hex');
        await client.query("INSERT INTO suspension_appeals(id,suspension_id,player_id,statement,status) VALUES($1,$2,$3,$4,'pending')",[id,sus.rows[0].id,user.playerId,statement]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'SUSPENSION_APPEAL_SUBMITTED','player',$4,'{}'::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,user.playerId]);
        return {id,status:'pending'};
      });
      return sendJson(res,201,{ok:true,appeal});
    }
    const appealDecisionRoute=route.match(/^\/api\/appeals\/([^/]+)\/decision$/);
    if(method==='POST'&&appealDecisionRoute){
      const user=requireRole(await actor(req),['founder','support_admin']),input=await readBody(req),decision=clean(input.decision),note=clean(input.note),appealId=decodeURIComponent(appealDecisionRoute[1]);
      if(!['uphold','reinstate'].includes(decision))throw Object.assign(new Error('Choose uphold or reinstate.'),{status:400});
      const appeal=await withTransaction(async client=>{
        const a=await client.query('SELECT id,player_id,suspension_id,status FROM suspension_appeals WHERE id=$1 FOR UPDATE',[appealId]);
        if(!a.rowCount||a.rows[0].status!=='pending')throw Object.assign(new Error('Pending appeal not found.'),{status:404});
        const row=a.rows[0];
        await client.query('UPDATE suspension_appeals SET status=$2,decided_at=now(),decided_by=$3,decision_note=$4 WHERE id=$1',[appealId,decision,user.id,note]);
        if(decision==='reinstate'){
          await client.query("UPDATE players SET status='active',updated_at=now() WHERE id=$1 AND status='suspended'",[row.player_id]);
          await client.query('UPDATE suspensions SET lifted_at=now(),lifted_by=$2 WHERE id=$1 AND lifted_at IS NULL',[row.suspension_id,user.id]);
        }
        await client.query("INSERT INTO notifications(id,player_id,channel,category,message) VALUES($1,$2,'in_app','appeal',$3)",['N_'+crypto.randomBytes(8).toString('hex'),row.player_id,'Your suspension appeal decision: '+decision+'. '+note]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'SUSPENSION_APPEAL_DECIDED','appeal',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,appealId,JSON.stringify({decision,note})]);
        return {id:appealId,status:decision};
      });
      return sendJson(res,200,{ok:true,appeal});
    }

    if(method==='POST'&&route==='/api/profile'){
      const user=requireRole(await actor(req),['player']),input=await readBody(req);
      const methodName=clean(input.paymentMethod),number=clean(input.paymentNumber);
      const allowed=['MTN MoMo','Telecel Cash','AT Money','Bank transfer'];
      if(methodName&&!allowed.includes(methodName))throw Object.assign(new Error('Choose a supported payment method.'),{status:400});
      if(number&&normalizePhone(number).replace(/[^0-9]/g,'').length<9)throw Object.assign(new Error('Enter a valid payment account or phone number.'),{status:400});
      const preferences=input.notifications&&typeof input.notifications==='object'?{
        inApp:Boolean(input.notifications.inApp),whatsapp:Boolean(input.notifications.whatsapp),email:Boolean(input.notifications.email)
      }:null;
      await withTransaction(async client=>{
        const saved=await client.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[user.playerId]);
        if(!saved.rowCount)throw Object.assign(new Error('Player profile not found.'),{status:404});
        await client.query(
          'UPDATE players SET preferred_payment_method=COALESCE(NULLIF($2,\'\'),preferred_payment_method),payment_details_ciphertext=CASE WHEN $3<>\'\' THEN $4 ELSE payment_details_ciphertext END,notification_preferences=COALESCE($5::jsonb,notification_preferences),updated_at=now() WHERE id=$1',
          [user.playerId,methodName,number,number?encryptSensitive(normalizePhone(number)):null,preferences?JSON.stringify(preferences):null]
        );
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'PLAYER_PROFILE_UPDATED','player',$4,'{}'::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,user.playerId]);
      });
      return sendJson(res,200,{ok:true});
    }
    if(method==='POST'&&route==='/api/finance/contribution'){
      const user=requireRole(await actor(req),['finance_admin','founder']),input=await readBody(req),gross=Number(input.grossProfit),commissions=Number(input.referralCommissions),costs=Number(input.operatingCosts);
      if([gross,commissions,costs].some(x=>!Number.isFinite(x)||x<0))throw Object.assign(new Error('Enter valid non-negative financial amounts.'),{status:400});
      const contribution=Number((gross-commissions-costs).toFixed(2)),allocation=contribution>0?Number((contribution*.15).toFixed(2)):0,id='CON_'+crypto.randomBytes(8).toString('hex');
      await withTransaction(async client=>{
        await client.query('INSERT INTO prize_contributions(id,gross_profit,referral_commissions,operating_costs,contribution,allocation_rate,reserve_allocation,recorded_by,source_reference) VALUES($1,$2,$3,$4,$5,.15,$6,$7,NULLIF($8,\'\'))',[id,gross,commissions,costs,contribution,allocation,user.id,clean(input.sourceReference)]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'CONTRIBUTION_RECORDED','prize_contribution',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({gross,commissions,costs,contribution,allocation})]);
      });
      return sendJson(res,201,{ok:true,record:{id,grossProfit:gross,referralCommissions:commissions,operatingCosts:costs,contribution,allocation,at:new Date().toISOString(),createdBy:user.id}});
    }

    if(method==='POST'&&route==='/api/founder/approve-champions'){
      const user=requireRole(await actor(req),['founder']);
      const awards=await withTransaction(async client=>{
        const season=await client.query("SELECT id,ends_at FROM seasons WHERE status='closed_pending_approval' ORDER BY starts_at DESC LIMIT 1 FOR UPDATE");
        if(!season.rowCount)throw Object.assign(new Error('No season is awaiting championship approval.'),{status:404});
        const pending=await client.query("SELECT COUNT(*)::int AS n FROM referral_submissions WHERE status IN ('pending','disputed') AND purchase_at BETWEEN (SELECT starts_at FROM seasons WHERE id=$1) AND $2",[season.rows[0].id,season.rows[0].ends_at]);
        if(pending.rows[0].n)throw Object.assign(new Error('Resolve all pending and disputed referrals from this season before certifying champions.'),{status:409});
        const board=await client.query(
          "SELECT p.id,p.gaming_username,ss.seasonal_xp FROM player_season_stats ss JOIN players p ON p.id=ss.player_id WHERE ss.season_id=$1 AND p.status='active' ORDER BY ss.seasonal_xp DESC,ss.last_xp_reached_at ASC,p.created_at ASC",
          [season.rows[0].id]);
        const reserve=await client.query("SELECT COALESCE(SUM(reserve_allocation),0)::numeric AS total FROM prize_contributions");
        const used=await client.query("SELECT COALESCE(SUM(award_value),0)::numeric AS total FROM championship_awards WHERE status IN ('claimable','claimed','held')");
        const available=Math.max(0,Number(reserve.rows[0].total)-Number(used.rows[0].total));
        const tiers=[{name:'Veteran',min:500,max:999,rate:.10},{name:'Master',min:1000,max:1999,rate:.15},{name:'Grandmaster',min:2000,max:2999,rate:.20},{name:'Mythic',min:3000,max:Infinity,rate:.25}];
        const overall=board.rows[0]||null,selected=[];
        for(const tier of tiers){
          const eligible=board.rows.filter(p=>p.seasonal_xp>=tier.min&&p.seasonal_xp<=tier.max&&p.id!==overall?.id);
          if(eligible[0])selected.push({category:tier.name,player:eligible[0],rate:tier.rate});
        }
        if(overall)selected.push({category:'Overall',player:overall,rate:.30});
        const created=[];
        for(const award of selected){
          const amount=Number((available*award.rate).toFixed(2));
          const id='AWD_'+crypto.randomBytes(8).toString('hex');
          await client.query("INSERT INTO championship_awards(id,season_id,player_id,category,seasonal_xp,allocation_rate,performance_factor,award_value,cash_target,product_cost_target,recognition_cost_target,status,founder_approved_by,approved_at) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10,'claimable',$11,now())",[id,season.rows[0].id,award.player.id,award.category,award.player.seasonal_xp,award.rate,amount,Number((amount*.5).toFixed(2)),Number((amount*.35).toFixed(2)),Number((amount*.15).toFixed(2)),user.id]);
          await client.query("INSERT INTO notifications(id,player_id,channel,category,message) VALUES($1,$2,'in_app','champion',$3)",['N_'+crypto.randomBytes(8).toString('hex'),award.player.id,'Founder approved your '+award.category+' Champion award: GH₵'+amount.toFixed(2)+'.']);
          created.push({id,category:award.category,playerId:award.player.id,playerName:award.player.gaming_username,seasonalXP:award.player.seasonal_xp,amount,status:'claimable'});
        }
        await client.query("UPDATE seasons SET status='certified',founder_approved_at=now() WHERE id=$1",[season.rows[0].id]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'CHAMPIONS_CERTIFIED','season',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,season.rows[0].id,JSON.stringify({awards:created,availableReserve:available})]);
        return created;
      });
      return sendJson(res,200,{ok:true,awards});
    }
    if(method==='POST'&&route==='/api/founder/season'){
      const user=requireRole(await actor(req),['founder']),input=await readBody(req),name=clean(input.name),start=new Date(input.startAt||Date.now()),end=new Date(input.endAt);
      if(name.length<2||!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||end<=start)throw Object.assign(new Error('Provide a season name and valid start and end dates.'),{status:400});
      const season=await withTransaction(async client=>{
        const active=await client.query("SELECT id FROM seasons WHERE status='active' FOR UPDATE");
        if(active.rowCount)throw Object.assign(new Error('Close the current season before starting another.'),{status:409});
        const n=await client.query('SELECT COALESCE(MAX(season_number),0)+1 AS next FROM seasons'),num=Number(n.rows[0].next),id='S'+String(num).padStart(3,'0');
        await client.query("INSERT INTO seasons(id,season_number,name,starts_at,ends_at,status,created_by) VALUES($1,$2,$3,$4,$5,'active',$6)",[id,num,name,start.toISOString(),end.toISOString(),user.id]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'SEASON_CREATED','season',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({name,startAt:start,endAt:end})]);
        return {id,number:num,name,startAt:start.toISOString(),endAt:end.toISOString(),status:'active'};
      });
      return sendJson(res,201,{ok:true,season});
    }
    if(method==='POST'&&route==='/api/founder/close-season'){
      const user=requireRole(await actor(req),['founder']);
      const result=await withTransaction(async client=>{
        const s=await client.query("SELECT id,ends_at FROM seasons WHERE status='active' ORDER BY starts_at DESC LIMIT 1 FOR UPDATE");
        if(!s.rowCount)throw Object.assign(new Error('No active season.'),{status:404});
        await client.query("UPDATE seasons SET status='closed_pending_approval',closed_at=now() WHERE id=$1",[s.rows[0].id]);
        const p=await client.query("SELECT COUNT(*)::int AS count FROM referral_submissions WHERE status='pending' AND purchase_at<=$1",[s.rows[0].ends_at]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'SEASON_CLOSED_PENDING_REVIEW','season',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,s.rows[0].id,JSON.stringify({pending:p.rows[0].count})]);
        return {id:s.rows[0].id,pending:p.rows[0].count};
      });
      return sendJson(res,200,{ok:true,pending:result.pending,season:result});
    }


    if(method==='POST'&&route==='/api/finance/batch'){
      const user=requireRole(await actor(req),['finance_admin','founder']);
      const batch=await withTransaction(async client=>{
        const pause=await client.query("SELECT setting_value FROM system_settings WHERE setting_key='globalPause'");
        if(pause.rows[0]?.setting_value===true)throw Object.assign(new Error('Global Pause prevents payment batch preparation.'),{status:423});
        const disputed=await client.query("SELECT DISTINCT ambassador_player_id FROM referral_submissions WHERE status='disputed'");
        const excluded=disputed.rows.map(x=>x.ambassador_player_id);
        const due=await client.query(
          "SELECT p.id,p.preferred_payment_method,p.payment_details_ciphertext,COALESCE(SUM(c.amount) FILTER(WHERE c.transaction_type='earned' AND c.status='outstanding'),0)-COALESCE(SUM(c.amount) FILTER(WHERE c.transaction_type='adjustment' AND c.status='outstanding'),0) AS due FROM players p JOIN commission_transactions c ON c.player_id=p.id WHERE p.status='active' AND NOT(p.id=ANY($1::text[])) GROUP BY p.id,p.preferred_payment_method,p.payment_details_ciphertext HAVING COALESCE(SUM(c.amount) FILTER(WHERE c.transaction_type='earned' AND c.status='outstanding'),0)>COALESCE(SUM(c.amount) FILTER(WHERE c.transaction_type='paid' AND c.status='processed'),0) ORDER BY p.id",[excluded]);
        if(!due.rowCount)throw Object.assign(new Error('There are no eligible outstanding commissions.'),{status:400});
        const id='PAY_'+crypto.randomBytes(8).toString('hex');let total=0;
        for(const item of due.rows){
          const amount=Number(item.due);if(!(amount>0))continue;
          total+=amount;
          await client.query("INSERT INTO payment_batch_items(id,batch_id,player_id,amount,payment_method,payment_details_ciphertext,status) VALUES($1,$2,$3,$4,$5,$6,'pending')",['PBI_'+crypto.randomBytes(8).toString('hex'),id,item.id,amount,item.preferred_payment_method,item.payment_details_ciphertext]);
          await client.query("UPDATE commission_transactions SET status='approved',payment_batch_id=$2 WHERE player_id=$1 AND transaction_type='earned' AND status='outstanding'",[item.id,id]);
        }
        if(!(total>0))throw Object.assign(new Error('There are no positive outstanding commissions.'),{status:400});
        await client.query("INSERT INTO payment_batches(id,status,total_amount,created_by) VALUES($1,'awaiting_founder_approval',$2,$3)",[id,total,user.id]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'PAYMENT_BATCH_PREPARED','payment_batch',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({total,items:due.rowCount})]);
        return {id,total,status:'awaiting_founder_approval'};
      });
      return sendJson(res,201,{ok:true,batch});
    }
    const batchApproveRoute=route.match(/^\/api\/finance\/batch\/([^/]+)\/approve$/);
    if(method==='POST'&&batchApproveRoute){
      const user=requireRole(await actor(req),['founder']),id=decodeURIComponent(batchApproveRoute[1]);
      const result=await withTransaction(async client=>{
        const b=await client.query("SELECT id,status,total_amount FROM payment_batches WHERE id=$1 FOR UPDATE",[id]);
        if(!b.rowCount||b.rows[0].status!=='awaiting_founder_approval')throw Object.assign(new Error('Batch not found or not awaiting approval.'),{status:404});
        await client.query("UPDATE payment_batches SET status='approved_for_processing',approved_by=$2,approved_at=now() WHERE id=$1",[id,user.id]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'PAYMENT_BATCH_APPROVED','payment_batch',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({total:Number(b.rows[0].total_amount)})]);
        return {id,status:'approved_for_processing',total:Number(b.rows[0].total_amount)};
      });
      return sendJson(res,200,{ok:true,batch:result});
    }
    const batchProcessRoute=route.match(/^\/api\/finance\/batch\/([^/]+)\/mark-processed$/);
    if(method==='POST'&&batchProcessRoute){
      const user=requireRole(await actor(req),['finance_admin','founder']),input=await readBody(req),evidence=clean(input.evidence),id=decodeURIComponent(batchProcessRoute[1]);
      if(evidence.length<3)throw Object.assign(new Error('Add a real transaction reference after the transfer has been completed.'),{status:400});
      const result=await withTransaction(async client=>{
        const b=await client.query("SELECT id,status FROM payment_batches WHERE id=$1 FOR UPDATE",[id]);
        if(!b.rowCount||b.rows[0].status!=='approved_for_processing')throw Object.assign(new Error('Approved payment batch not found.'),{status:404});
        const items=await client.query("SELECT i.id,i.player_id,i.amount,p.status AS player_status FROM payment_batch_items i JOIN players p ON p.id=i.player_id WHERE i.batch_id=$1 ORDER BY i.player_id FOR UPDATE OF i,p",[id]);
        let paid=0,held=0;
        for(const item of items.rows){
          const dispute=await client.query("SELECT EXISTS(SELECT 1 FROM referral_submissions WHERE ambassador_player_id=$1 AND status='disputed') AS has_dispute",[item.player_id]);
          if(item.player_status!=='active'||dispute.rows[0].has_dispute){await client.query("UPDATE payment_batch_items SET status='held',failure_reason=$2 WHERE id=$1",[item.id,item.player_status!=='active'?'Player suspended':'Referral dispute']);await client.query("UPDATE commission_transactions SET status='outstanding',payment_batch_id=NULL WHERE player_id=$1 AND transaction_type='earned' AND status='approved' AND payment_batch_id=$2",[item.player_id,id]);held+=Number(item.amount);continue;}
          await client.query("UPDATE payment_batch_items SET status='processed',provider_reference=$2 WHERE id=$1",[item.id,evidence]);
          const commissions=await client.query("UPDATE commission_transactions SET status='processed' WHERE player_id=$1 AND transaction_type='earned' AND status='approved' AND payment_batch_id=$2 RETURNING amount",[item.player_id,id]);
          const sum=commissions.rows.reduce((n,x)=>n+Number(x.amount),0);paid+=Math.min(sum,Number(item.amount));
          await client.query("INSERT INTO commission_transactions(id,player_id,payment_batch_id,amount,transaction_type,status,idempotency_key,actor_account_id,note) VALUES($1,$2,$3,$4,'paid','processed',$5,$6,$7)",['COM_'+crypto.randomBytes(8).toString('hex'),item.player_id,id,item.amount,'batch-paid:'+id+':'+item.player_id,user.id,evidence]);
        }
        await client.query("UPDATE payment_batches SET status=CASE WHEN $3>0 THEN 'partially_held' ELSE 'processed' END,paid_amount=$2,held_amount=$3,processed_at=now(),evidence_reference=$4 WHERE id=$1",[id,paid,held,evidence]);
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'PAYMENT_BATCH_PROCESSED','payment_batch',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({paid,held,evidence,warning:'External transfer must have been completed before recording.'})]);
        return {id,status:'processed',paidAmount:paid,heldAmount:held};
      });
      return sendJson(res,200,{ok:true,batch:result});
    }
    if(method==='POST'&&route==='/api/founder/add-admin'){
      const user=requireRole(await actor(req),['founder']),input=await readBody(req),username=clean(input.username).toLowerCase(),password=String(input.password||''),role=clean(input.role),displayName=clean(input.displayName)||username;
      if(!/^[a-z0-9._-]{3,32}$/.test(username)||password.length<12||!['verification_admin','support_admin','finance_admin','distributor'].includes(role))throw Object.assign(new Error('Use a 3–32 character username, a password of at least 12 characters, and a valid administrator role.'),{status:400});
      const saved=await withTransaction(async client=>{
        const id='U_'+crypto.randomBytes(8).toString('hex');
        try{await client.query("INSERT INTO accounts(id,username,password_hash,role,display_name) VALUES($1,$2,$3,$4,$5)",[id,username,passwordHash(password),role,displayName]);}
        catch(e){if(e.code==='23505')throw Object.assign(new Error('That username is already in use.'),{status:409});throw e;}
        await client.query("INSERT INTO audit_logs(id,actor_account_id,actor_role,action,target_type,target_id,details) VALUES($1,$2,$3,'ADMIN_ACCOUNT_CREATED','account',$4,$5::jsonb)",['AUD_'+crypto.randomBytes(8).toString('hex'),user.id,user.role,id,JSON.stringify({username,role})]);
        return {id,username,role,displayName};
      });
      return sendJson(res,201,{ok:true,user:saved});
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
