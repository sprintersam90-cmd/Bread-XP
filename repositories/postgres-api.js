'use strict';

const crypto = require('node:crypto');
const { authenticateAccount, createPlayerAccount } = require('./accounts');
const { createSession, findSession, revokeSession } = require('./sessions');
const { getPlatformState } = require('./platform-state');
const { getPool } = require('../db');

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
