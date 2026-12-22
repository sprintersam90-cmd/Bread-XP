'use strict';

const crypto = require('node:crypto');
const { authenticateAccount, createPlayerAccount } = require('./accounts');
const { createSession, findSession, revokeSession } = require('./sessions');
const { getPlatformState } = require('./platform-state');
const { getPool, withTransaction } = require('../db');
const { encryptSensitive, lookupHash, normalizePhone } = require('../security');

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
  res.setHeader('Set-Cookie', COOKIE + '=' + encodeURIComponent(token) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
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
    const inventoryRoute = route.match(/^\\/api\\/store\\/admin\\/products\\/(\\d+)\\/inventory$/);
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
        getPool().query('SELECT id, name, fee_pesewas FROM breadxp_v2.delivery_zones WHERE is_active = TRUE ORDER BY name'),
        getPool().query('SELECT id, name, location_description FROM breadxp_v2.collection_points WHERE is_active = TRUE ORDER BY name')
      ]);
      return sendJson(res, 200, {
        deliveryZones: zones.rows.map(row => ({ id:Number(row.id), name:row.name, feePesewas:Number(row.fee_pesewas) })),
        collectionPoints: points.rows.map(row => ({ id:Number(row.id), name:row.name, locationDescription:row.location_description }))
      });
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
      if (fulfilmentType === 'collection' && !collectionPointId) {
        throw Object.assign(new Error('Choose an available collection point.'), { status:400 });
      }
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
        if (fulfilmentType === 'collection') {
          const found = await client.query(
            'SELECT id FROM breadxp_v2.collection_points WHERE id=$1 AND is_active=TRUE FOR SHARE',
            [collectionPointId]
          );
          if (!found.rowCount) throw Object.assign(new Error('That collection point is no longer available.'), { status:409 });
          point = found.rows[0];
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
                AND fulfilment_status IN ('delivered','collected')
                AND payment_status='confirmed'
           ) AS has_previous_order`,
          [phoneHash]
        );
        const deliveryFee = zone ? Number(zone.fee_pesewas) : 0;
        const total = subtotal + deliveryFee;
        const needsReview = fulfilmentType === 'delivery' && !zone;
        const orderCode = 'BW-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + crypto.randomBytes(6).toString('hex').toUpperCase();
        const inserted = await client.query(
          `INSERT INTO breadxp_v2.orders
             (order_code, account_id, customer_name, customer_phone_ciphertext,
              customer_phone_lookup_hash, fulfilment_type, delivery_zone_id,
              delivery_address, collection_point_id, payment_method, payment_status,
              fulfilment_status, subtotal_pesewas, delivery_fee_pesewas, total_pesewas,
              first_purchase_eligible, updated_at)
           VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$12,$13,$14,now())
           RETURNING id, order_code, fulfilment_status, payment_status`,
          [orderCode, customerName, phoneCiphertext, phoneHash, fulfilmentType,
           zone?.id || null, fulfilmentType === 'delivery' ? deliveryAddress : null,
           point?.id || null, paymentMethod, needsReview ? 'under_review' : 'placed',
           subtotal, deliveryFee, total, !previous.rows[0].has_previous_order]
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
            orderCode, fulfilmentType, paymentMethod, itemCount:items.length,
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
          totalPesewas:total,
          itemCount:items.length
        };
      });
      return sendJson(res, 201, { ok:true, order:result });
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
