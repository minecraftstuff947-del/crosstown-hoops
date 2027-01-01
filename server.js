'use strict';
// The game server of Dunk Dynasty. It keeps the list of open lobbies, hands out join codes, and passes packets between
// the player who opened a lobby and the ones who joined it. The games themselves run on the players' own devices.
// Lobbies live in memory: a restart closes them. Who owns which name stands in players.js, the page for the owner in admin.js.
// No names, ids, addresses or codes are written to the log.

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const players = require('./players');
const admin = require('./admin');

const PORT = Number(process.env.PORT) || 10000;
const PROTOCOL = 1;                     // goes up when the messages below change; the game checks it too

const MAX = {
  players: 300,                         // connections in all
  perAddress: 12,                       // connections from one home
  lobbies: 100,
  seats: 10,
  packet: 1500,                         // bytes in one game packet
  text: 1200,                           // characters in one request
  helloMs: 10000,                       // time to say who you are
  graceMs: 12000,                       // a place stays free this long after a lost connection
  namesPerHour: 8,                      // new or changed names from one address
  joinsPerMinute: 20,                   // tries from one address, so nobody can guess codes
  behind: 12 * 1024,                    // more than this waiting for somebody: old positions are left out
  stuck: 256 * 1024                     // more than this: the connection is given up
};

const lobbies = new Map();              // code -> lobby
const homes = new Map();                // address -> { open, joins, since }
let sentBytes = 0;

// ---------------------------------------------------------------- names that everybody can read

// the same check as in the game (Scripts/Online/House.cs). Each letter is moved on by thirteen, so the words don't stand here in plain sight
const never = 'shpx fuvg avttre avttn snttbg phag ovgpu chffl juber anmv uvgyre xvxr ergneq cbea cravf intvan qvyqb wvmm fyhg pbpxfhpx gjng wnpxnff nffubyr zbyrfg crqbcuvyr genaal puvax tbbx jrgonpx ornare uragnv'.split(' ').map(turn);
const alone = 'snt sntf encr encre encvfg pbpx qvpx nff nany phz fcvp fcvpf fcvpx cnxv xxx xlf crqb gvgf ubzb qlxr uber cvff nahf frzra jnax jnaxre pbba'.split(' ').map(turn);
const looks = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g' };

function turn(s) { return s.replace(/[a-z]/g, c => String.fromCharCode(97 + (c.charCodeAt(0) - 84) % 26)); }
function once(s) { return s.replace(/(.)\1+/g, '$1'); }

function rude(name) {
  const plain = name.toLowerCase().replace(/[0-9]/g, d => looks[d] || d);
  const joined = plain.replace(/[^a-z]/g, ''), single = once(joined), words = ' ' + plain.replace(/[^a-z]/g, ' ') + ' ';
  return never.some(w => joined.includes(w) || (w === once(w) && w.length > 3 && single.includes(w))) ||
    alone.some(w => words.includes(' ' + w + ' ') || joined === w);
}

function cleanName(s) {
  s = String(s).trim().slice(0, 14).trim();
  return /^[A-Za-z0-9_\-. ]{3,14}$/.test(s) && !rude(s) ? s : 'Player';
}

function number(s, least, most) { const n = parseInt(s, 10); return Number.isFinite(n) ? Math.min(most, Math.max(least, n)) : least; }
function word(s, most) { return String(s).replace(/[^A-Za-z0-9._\-]/g, '').slice(0, most); }

// what others see of a lobby is put together again from checked parts, so nothing else can travel along
function cleanCard(line) {
  if (typeof line !== 'string' || line.length > 400) return null;
  const p = line.split('\n');
  if (p.length < 11) return null;
  const name = cleanName(p[3]);
  return [word(p[0], 16), word(p[1], 12), name, name, word(p[4], 16), number(p[5], 0, 20), number(p[6], 1, 99), number(p[7], 2, 99), number(p[8], 0, 255), number(p[9], 1, 99), p[10] === '1' ? 1 : 0].join('\n');
}

// ---------------------------------------------------------------- the front door

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/admin' || path.startsWith('/admin/')) {
    admin.handle(req, res, path, addressOf(req), () => new Set([...wss.clients].filter(c => c.ok && c.player).map(c => c.player.id)), changed)
      .catch(e => { console.error('the page for the owner:', e && e.message); if (!res.headersSent) { res.writeHead(400); } res.end(); });
    return;
  }
  if ((req.method !== 'GET' && req.method !== 'HEAD') || (path !== '/' && path !== '/health')) { res.writeHead(404); res.end(); return; }
  let here = 0;
  for (const c of wss.clients) if (c.ok) here++;
  const body = JSON.stringify({ game: 'crosstown-hoops', protocol: PROTOCOL, players: here, lobbies: lobbies.size });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
});
server.headersTimeout = 10000;
server.requestTimeout = 15000;
server.maxHeadersCount = 60;

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX.packet + 16, perMessageDeflate: false, clientTracking: true });

// Render puts the address of the player in this header. It is only counted, never written down
function addressOf(req) {
  const f = req.headers['x-forwarded-for'];
  return (f ? String(f).split(',')[0].trim() : req.socket.remoteAddress || '').slice(0, 64);
}

function home(address) {
  let h = homes.get(address);
  if (!h) homes.set(address, h = { open: 0, joins: 0, since: Date.now(), names: 0, hour: Date.now() });
  if (Date.now() - h.since > 60000) { h.since = Date.now(); h.joins = 0; }
  if (Date.now() - h.hour > 3600000) { h.hour = Date.now(); h.names = 0; }
  return h;
}

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  const refuse = why => { socket.end('HTTP/1.1 ' + why + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); };
  if ((req.url || '').split('?')[0] !== '/play') return refuse('404 Not Found');
  const address = addressOf(req);
  if (stopping || wss.clients.size >= MAX.players || home(address).open >= MAX.perAddress) return refuse('429 Too Many Requests');
  wss.handleUpgrade(req, socket, head, ws => {
    home(address).open++;
    ws.address = address;
    welcome(ws);
  });
});

function welcome(ws) {
  ws.ok = false; ws.alive = true; ws.lobby = null; ws.id = -1; ws.version = ''; ws.player = null; ws.knows = false; ws.seed = null;
  ws.count = 0; ws.bytes = 0; ws.since = Date.now(); ws.listed = 0;
  ws.late = setTimeout(() => { if (!ws.ok) ws.close(1008); }, MAX.helloMs);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});                                  // a close follows
  ws.on('message', (data, binary) => {
    if (!allowed(ws, data.length)) { ws.close(1008); return; }
    try { if (binary) pass(ws, data); else request(ws, data); }
    catch (e) { console.error('a message was left out:', e && e.message); }
  });
  ws.on('close', () => {
    clearTimeout(ws.late);
    const h = homes.get(ws.address);
    if (h) { h.open--; if (h.open <= 0 && Date.now() - h.hour > 3600000) homes.delete(ws.address); }
    lost(ws);
  });
}

// nobody needs more than this. Whoever opened a lobby passes on the others, so they may send more
function allowed(ws, size) {
  const now = Date.now();
  if (now - ws.since > 1000) { const s = (now - ws.since) / 1000; ws.count = Math.max(0, ws.count - s * room(ws)); ws.bytes = Math.max(0, ws.bytes - s * room(ws) * 700); ws.since = now; }
  ws.count++; ws.bytes += size;
  return ws.count < room(ws) * 6 && ws.bytes < room(ws) * 700 * 6;
}
function room(ws) { return 60 + (ws.lobby && ws.id === 0 ? ws.lobby.guests.size * 45 : 0); }       // messages a second

// ---------------------------------------------------------------- sending

function say(ws, message) { if (ws && ws.readyState === 1) { const s = JSON.stringify(message); sentBytes += s.length; ws.send(s); } }

/** A game packet: who it is from, whether it may be left out, and the bytes as they came. */
function pass(ws, data) {
  const lobby = ws.lobby;
  if (!lobby || data.length < 3 || data.length > MAX.packet) return;
  const to = ws.id === 0 ? lobby.guests.get(data[0]) : lobby.host;
  if (!to || !to.ws || to.ws.readyState !== 1) return;
  const waiting = to.ws.bufferedAmount;
  if (waiting > MAX.stuck) { to.ws.terminate(); return; }
  // a position that would arrive late is worth nothing: the next one is already on its way
  if (data[1] === 1 && waiting > MAX.behind) return;
  data[0] = ws.id;
  sentBytes += data.length;
  to.ws.send(data, { binary: true });
}

// ---------------------------------------------------------------- lobbies

const letters = '23456789BCDFGHJKMNPQRTVWXY';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += letters[crypto.randomInt(letters.length)];
    if (!lobbies.has(c)) return c;
  }
}
function newKey() { return crypto.randomBytes(12).toString('hex'); }

function request(ws, data) {
  if (data.length > MAX.text) return ws.close(1009);
  let m;
  try { m = JSON.parse(data.toString('utf8')); } catch (e) { return ws.close(1007); }
  if (!m || typeof m !== 'object') return;
  if (!ws.ok) {
    if (m.t !== 'hello') return ws.close(1008);
    if (m.p !== PROTOCOL) { say(ws, { t: 'no', why: 'protocol' }); return ws.close(1000); }
    ws.ok = true; ws.version = word(m.v, 12);
    clearTimeout(ws.late);
    ws.knows = m.a === 1;                                   // a game from V1.9 on, which has names of its own
    if (!ws.knows) return say(ws, { t: 'hello' });
    ws.seed = typeof m.key === 'string' ? m.key : null;
    return settled().then(() => {
      if (ws.readyState !== 1) return;
      if (players.state.broken) return say(ws, { t: 'hello', acc: 0 });
      ws.player = players.find(ws.seed);
      say(ws, { t: 'hello', acc: 1, ...(ws.player ? { name: ws.player.name, gifts: ws.player.gifts } : {}) });
    });
  }
  switch (m.t) {
    case 'name': return name(ws, m);
    case 'list': return list(ws);
    case 'open': return open(ws, m);
    case 'card': if (ws.lobby && ws.id === 0) { const c = signed(ws, cleanCard(m.card)); if (c) { ws.lobby.card = c; ws.lobby.seats = seats(c); } } return;
    case 'join': return join(ws, m);
    case 'back': return back(ws, m);
    case 'drop': if (ws.lobby && ws.id === 0) out(ws.lobby, m.id, true); return;
    case 'leave': return leave(ws);
  }
}

/** The list of players comes from GitHub when the server starts. Until then everybody waits a moment. */
function settled() { return new Promise(ok => { const look = () => players.state.ready ? ok() : setTimeout(look, 150); look(); }); }

/** A new player, or another name for an old one. */
function name(ws, m) {
  if (!ws.knows || ws.lobby || players.state.broken || !players.state.ready) return;
  const want = String(m.name).trim(), h = home(ws.address);
  if (cleanName(want) !== want) return say(ws, { t: 'name', why: 'letters' });
  if (ws.player && ws.player.name === want) return say(ws, { t: 'name', name: want, gifts: ws.player.gifts });
  if (h.names >= MAX.namesPerHour) return say(ws, { t: 'name', why: 'slow' });
  const r = players.claim(want, ws.player, ws.seed);
  if (r.why) return say(ws, { t: 'name', why: r.why });
  h.names++;
  ws.player = r.player; if (r.key) ws.seed = r.key;
  say(ws, { t: 'name', name: r.player.name, gifts: r.player.gifts, ...(r.key ? { key: r.key } : {}) });
}

/** On the card of a lobby stands the name that belongs to whoever opened it, whatever their game wrote there. */
function signed(ws, card) {
  if (!card) return card;
  const p = card.split('\n');
  if (ws.player) p[2] = p[3] = ws.player.name;
  else if (players.named(p[3])) p[2] = p[3] = 'Player';        // an older game under a name that is somebody's
  return p.join('\n');
}

/** Everybody in a lobby hears from the server who the others are, so nobody can come in under another name or with things they never got. */
function roster(lobby) {
  const who = [lobby.host, ...lobby.guests.values()].filter(p => p.player).map(p => ({ name: p.player.name, gifts: p.player.gifts }));
  for (const p of [lobby.host, ...lobby.guests.values()]) if (p.ws && p.ws.knows) say(p.ws, { t: 'who', who });
}

/** The owner gave somebody something or took it back. */
function changed(player, removed) {
  for (const ws of wss.clients) {
    if (ws.player !== player) continue;
    if (removed) { ws.close(1000); continue; }
    say(ws, { t: 'gifts', gifts: player.gifts });
    if (ws.lobby) roster(ws.lobby);
  }
}

function seats(card) { return Math.min(MAX.seats, Number(card.split('\n')[7])); }

function list(ws) {
  const now = Date.now();
  if (now - ws.listed < 800) return;
  ws.listed = now;
  const rooms = [];
  for (const l of lobbies.values()) { if (l.listed && l.host.ws) rooms.push({ code: l.code, card: l.card }); if (rooms.length >= 50) break; }
  say(ws, { t: 'list', rooms });
}

function open(ws, m) {
  if (ws.lobby) return;
  if (nameless(ws)) return say(ws, { t: 'no', why: 'name' });
  const card = signed(ws, cleanCard(m.card));
  if (!card) return say(ws, { t: 'no', why: 'card' });
  if (lobbies.size >= MAX.lobbies) return say(ws, { t: 'no', why: 'busy' });
  const lobby = { code: newCode(), card, seats: seats(card), listed: m.listed === true, version: ws.version, host: { ws, key: newKey(), player: ws.player }, guests: new Map(), next: 1 };
  lobbies.set(lobby.code, lobby);
  ws.lobby = lobby; ws.id = 0;
  say(ws, { t: 'opened', code: lobby.code, key: lobby.host.key });
  roster(lobby);
}
/** Without a name of your own you can look, but not play. */
function nameless(ws) { return ws.knows && !players.state.broken && !ws.player; }

function join(ws, m) {
  if (ws.lobby) return;
  if (nameless(ws)) return say(ws, { t: 'no', why: 'name' });
  const h = home(ws.address);
  if (++h.joins > MAX.joinsPerMinute) return say(ws, { t: 'no', why: 'slow' });
  const lobby = lobbies.get(word(m.code, 12).toUpperCase());
  if (!lobby) return say(ws, { t: 'no', why: 'code' });
  if (lobby.version !== ws.version) return say(ws, { t: 'no', why: 'version', v: lobby.version });
  if (lobby.guests.size >= lobby.seats - 1) return say(ws, { t: 'no', why: 'full' });
  let id = lobby.next;
  while (lobby.guests.has(id)) id = id % 250 + 1;
  lobby.next = id % 250 + 1;
  const place = { ws, key: newKey(), timer: null, player: ws.player };
  lobby.guests.set(id, place);
  ws.lobby = lobby; ws.id = id;
  say(ws, { t: 'joined', id, key: place.key });
  // the host learns who it is before the first word from them
  say(lobby.host.ws, { t: 'in', id, ...(ws.player ? { name: ws.player.name, gifts: ws.player.gifts } : {}) });
  roster(lobby);
}

/** Somebody whose connection broke takes their place again. */
function back(ws, m) {
  if (ws.lobby) return;
  const lobby = lobbies.get(word(m.code, 12).toUpperCase());
  const place = lobby && (m.id === 0 ? lobby.host : lobby.guests.get(m.id));
  if (!place || typeof m.key !== 'string' || !same(m.key, place.key)) return say(ws, { t: 'no', why: 'gone' });
  const old = place.ws;
  clearTimeout(place.timer); place.timer = null;
  place.ws = ws; ws.lobby = lobby; ws.id = m.id;
  if (old && old !== ws) { old.lobby = null; old.terminate(); }
  if (place.player) ws.player = place.player;
  say(ws, { t: 'back' });
  roster(lobby);
}
function same(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }

function lost(ws) {
  const lobby = ws.lobby;
  if (!lobby) return;
  ws.lobby = null;
  const place = ws.id === 0 ? lobby.host : lobby.guests.get(ws.id), id = ws.id;
  if (!place || place.ws !== ws) return;
  place.ws = null;
  place.timer = setTimeout(() => { if (id === 0) end(lobby); else out(lobby, id, false); }, MAX.graceMs);
}

function leave(ws) {
  const lobby = ws.lobby;
  if (!lobby) return;
  if (ws.id === 0) end(lobby); else { out(lobby, ws.id, false); }
}

/** One guest is out: they left, their connection is gone for good, or the host doesn't want them. */
function out(lobby, id, told) {
  const place = lobby.guests.get(id);
  if (!place) return;
  clearTimeout(place.timer);
  lobby.guests.delete(id);
  if (place.ws) { place.ws.lobby = null; if (told) say(place.ws, { t: 'gone' }); }
  if (!told) say(lobby.host.ws, { t: 'out', id });
}

function end(lobby) {
  if (!lobbies.delete(lobby.code)) return;
  clearTimeout(lobby.host.timer);
  if (lobby.host.ws) lobby.host.ws.lobby = null;
  for (const g of lobby.guests.values()) { clearTimeout(g.timer); if (g.ws) { g.ws.lobby = null; say(g.ws, { t: 'gone' }); } }
  lobby.guests.clear();
}

// ---------------------------------------------------------------- keeping house

// a connection that died without a word would otherwise stay for ever
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  for (const [a, h] of homes) if (h.open <= 0 && Date.now() - h.hour > 3600000) homes.delete(a);
}, 15000).unref();

setInterval(() => { if (wss.clients.size > 0) console.log(`connections ${wss.clients.size}, lobbies ${lobbies.size}, sent ${(sentBytes / 1048576).toFixed(1)} MB since the start`); }, 600000).unref();

// a new version goes live, or Render moves the server: tell everybody, then stop
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const ws of wss.clients) { say(ws, { t: 'bye' }); ws.close(1001); }
  server.close();
  const end_ = () => process.exit(0);
  players.stop().then(() => setTimeout(end_, 300), end_);
  setTimeout(end_, 20000);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

players.start();
server.listen(PORT, '0.0.0.0', () => console.log('Dunk Dynasty server is up on port ' + PORT));
