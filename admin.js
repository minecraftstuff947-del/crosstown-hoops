'use strict';
// The page /admin: every player with their id, and a way to give them things from the shop. Only somebody who knows the
// password in ADMIN_KEY on Render gets in. Nothing on it runs scripts, and nothing of it is ever sent to a player.

const crypto = require('crypto');
const players = require('./players');
const goods = require('./goods.json');

const KEY = (process.env.ADMIN_KEY || '').trim();
const SAFE = process.env.ADMIN_PLAIN !== '1';                 // only for trying it out on your own computer without https
const sessions = new Map();                                   // token -> { until, form }
const tries = new Map();                                      // address -> { n, since }
let all = { n: 0, since: 0 };
const names = new Map(goods.map(g => [g.id, g.name]));
const only = new Set(goods.filter(g => g.only).map(g => g.id));
const the = item => { const n = names.get(item) || 'thing'; return /^The /.test(n) ? n : 'the ' + n; };

const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

function send(res, code, body, more = {}) {
  const b = Buffer.from(body);
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", ...more
  });
  res.end(b);
}
const go = (res, to, more = {}) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...more }); res.end(); };

const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;background:#15120f;color:#f4efe8;font:16px/1.5 system-ui,sans-serif}main{max-width:1040px;margin:0 auto;padding:28px 20px 60px}h1{font-size:26px;margin:0 0 4px}p{margin:6px 0;color:#b9b0a4}
.box{background:#211c17;border:1px solid #3a322a;border-radius:14px;padding:18px;margin:18px 0}.bad{border-color:#d8553f;color:#ffd9d2}.good{border-color:#4d9a63;color:#d6f3dd}
input,select,button{font:inherit;border-radius:9px;border:1px solid #4a4036;background:#15120f;color:#f4efe8;padding:9px 12px;max-width:100%}button{background:#e8792b;border-color:#e8792b;color:#1a0f06;font-weight:700;cursor:pointer}button.quiet{background:none;color:#f4efe8;border-color:#4a4036;font-weight:500;padding:4px 10px}
form.row{display:flex;gap:10px;flex-wrap:wrap}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:10px 8px;border-top:1px solid #322b24;vertical-align:top}th{color:#b9b0a4;font-weight:500;border:0}code{font-size:15px;color:#ffc48f;user-select:all}.tags form{display:inline-block;margin:0 6px 6px 0}.wide{overflow-x:auto}.on{color:#7fd79a}summary{cursor:pointer;color:#b9b0a4}
</style><main>${body}</main></html>`;

function cookie(req) { const m = /(?:^|;\s*)dd=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || ''); if (!m) return null; const s = sessions.get(m[1]); if (!s || s.until < Date.now()) { sessions.delete(m[1]); return null; } return { ...s, token: m[1] }; }

function read(req) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 4000) { no(new Error('too long')); req.destroy(); } });
    req.on('end', () => ok(new URLSearchParams(s))); req.on('error', no);
  });
}

function slow(address) {
  const now = Date.now();
  if (now - all.since > 600000) { all = { n: 0, since: now }; tries.clear(); }
  let t = tries.get(address);
  if (!t) tries.set(address, t = { n: 0 });
  return ++t.n > 8 || ++all.n > 60;
}

const login = (why = '') => page('Dunk Dynasty', `<h1>Dunk Dynasty players</h1>${why ? `<div class="box bad">${why}</div>` : ''}<div class="box"><form class="row" method="post" action="/admin/login"><input type="password" name="key" placeholder="Password" autocomplete="current-password" autofocus required><button>Sign in</button></form><p>It is the ADMIN_KEY on Render.</p></div>`);

function home(s, query, online) {
  const find = (query.get('find') || '').slice(0, 30), said = (query.get('said') || '').slice(0, 120), bad = query.get('bad') === '1', f = `<input type="hidden" name="form" value="${s.form}">`;
  const key = players.fold(find), list = players.all().filter(p => !find || players.fold(p.name).includes(key) && key || p.id.toLowerCase().includes(find.toLowerCase())).sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1), some = list.slice(0, 200);
  const groups = [...new Set(goods.map(g => g.kind))], st = players.state;
  return page('Dunk Dynasty players', `<h1>Dunk Dynasty players</h1><p>${players.all().length} names, ${online.size} playing online right now. Only you see this page and the ids on it.</p>
${st.trouble ? `<div class="box bad">${esc(st.trouble)}</div>` : ''}${said ? `<div class="box ${bad ? 'bad' : 'good'}">${esc(said)}</div>` : ''}
<div class="box"><b>Give something</b><form class="row" method="post" action="/admin/give" style="margin-top:10px">${f}<input name="name" placeholder="Username" maxlength="14" required autocomplete="off"><select name="item" required>${groups.map(k => `<optgroup label="${esc(k)}">${goods.filter(g => g.kind === k).map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</optgroup>`).join('')}</select><button>Give</button></form><p>The Grim Reaper is yours: type your own username. Only one player can have it. Everything else can go to as many as you like. They have it the next time their game reaches the server, or at once when they are online.</p></div>
<div class="box wide"><form class="row" method="get" action="/admin"><input name="find" placeholder="Find a name or an id" value="${esc(find)}"><button class="quiet">Find</button></form>
<table><tr><th>Name</th><th>Id</th><th>Since</th><th>Given by you</th><th></th></tr>${some.map(p => `<tr><td><b>${esc(p.name)}</b>${online.has(p.id) ? ' <span class="on">online</span>' : ''}</td><td><code>${esc(p.id)}</code></td><td>${new Date(p.made).toISOString().slice(0, 10)}</td><td class="tags">${p.gifts.filter(g => names.has(g)).map(g => `<form method="post" action="/admin/take">${f}<input type="hidden" name="id" value="${esc(p.id)}"><input type="hidden" name="item" value="${g}"><button class="quiet" title="Take it back">${esc(names.get(g))} &times;</button></form>`).join('')}</td>
<td><details><summary>More</summary><form method="post" action="/admin/move">${f}<input type="hidden" name="id" value="${esc(p.id)}"><button class="quiet">Let a new device take this name</button></form><form method="post" action="/admin/remove">${f}<input type="hidden" name="id" value="${esc(p.id)}"><button class="quiet">Remove the player and free the name</button></form></details></td></tr>`).join('')}</table>${list.length > some.length ? '<p>The first 200. Use the search for the others.</p>' : ''}${list.length ? '' : '<p>Nobody yet.</p>'}</div>
<form method="post" action="/admin/out">${f}<button class="quiet">Sign out</button></form>`);
}

/** online: ids of who is connected. changed(player): tells them and the others in their lobby what they have now. */
async function handle(req, res, path, address, online, changed) {
  if (KEY.length < 12) return send(res, 503, page('Dunk Dynasty', '<h1>This page is off</h1><div class="box bad">Add ADMIN_KEY on Render, with at least 12 letters and numbers.</div>'));
  const s = cookie(req), query = new URL(req.url, 'http://x').searchParams;
  if (req.method === 'GET' && path === '/admin') return s ? send(res, 200, home(s, query, online())) : send(res, 200, login());
  if (req.method !== 'POST') return send(res, 404, page('Not here', '<h1>Not here</h1>'));
  const form = await read(req);
  if (path === '/admin/login') {
    if (slow(address)) return send(res, 429, login('Too many tries. Wait ten minutes.'));
    if (!same(form.get('key') || '', KEY)) return send(res, 403, login('That is not it.'));
    tries.delete(address);
    const token = crypto.randomBytes(32).toString('hex');
    if (sessions.size > 20) sessions.clear();
    sessions.set(token, { until: Date.now() + 12 * 3600 * 1000, form: crypto.randomBytes(16).toString('hex') });
    return go(res, '/admin', { 'Set-Cookie': `dd=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=43200${SAFE ? '; Secure' : ''}` });
  }
  if (!s) return go(res, '/admin');
  if (!same(form.get('form') || '', s.form)) return send(res, 403, login('Sign in again.'));
  if (path === '/admin/out') { sessions.delete(s.token); return go(res, '/admin', { 'Set-Cookie': 'dd=; Path=/admin; Max-Age=0' }); }
  const say = (t, bad) => go(res, '/admin?' + new URLSearchParams({ said: t, ...(bad ? { bad: '1' } : {}) }));
  const item = Number(form.get('item'));
  if (path === '/admin/give') {
    const p = players.named(form.get('name') || '');
    if (!p) return say('There is no player with the name ' + (form.get('name') || '') + ' yet. They have to open the game with V1.9 or newer once.', true);
    if (!names.has(item)) return say('The shop does not know that.', true);
    // there is only one of some things, like The Grim Reaper: it moves from whoever had it
    const before = only.has(item) ? players.all().filter(q => q !== p && q.gifts.includes(item)) : [];
    for (const q of before) { players.take(q, item); changed(q); }
    players.give(p, item); changed(p);
    return say(p.name + ' has ' + the(item) + ' now' + (before.length ? ', and ' + before.map(q => q.name).join(', ') + ' no longer has it.' : '.'));
  }
  const p = players.get(form.get('id') || '');
  if (!p) return say('That player is gone.', true);
  if (path === '/admin/take') { players.take(p, item); changed(p); return say(p.name + ' no longer has ' + the(item) + '.'); }
  if (path === '/admin/move') { players.letMove(p); return say('The next device that types the name ' + p.name + ' within a day gets it, with everything you gave.'); }
  if (path === '/admin/remove') { players.remove(p); changed(p, true); return say(p.name + ' is removed, and the name is free.'); }
  return send(res, 404, page('Not here', '<h1>Not here</h1>'));
}

module.exports = { handle };
