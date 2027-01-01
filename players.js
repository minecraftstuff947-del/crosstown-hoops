'use strict';
// Who is who. Every player has a name that nobody else can have, an id that only the owner of this server sees, and the
// things the owner gave them. A player proves who they are with a key that stays on their device; here only its print is kept.
//
// A free service on Render forgets its files whenever it sleeps, so the list is kept as players.json in a private repository
// on GitHub. Three settings on Render make that work, and README.md says where they come from:
//   ADMIN_KEY      the password of the page /admin
//   PLAYERS_REPO   yourname/dunk-dynasty-players
//   GITHUB_TOKEN   a token that may read and write the contents of that one repository

const crypto = require('crypto');

const API = process.env.GITHUB_API || 'https://api.github.com';
const TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const REPO = (process.env.PLAYERS_REPO || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
const FILE = 'players.json';
const SAVE_AFTER = Number(process.env.SAVE_AFTER) || 4000, SAVE_EVERY = Number(process.env.SAVE_EVERY) || 20000;
const HANDOVER = 24 * 3600 * 1000;                            // so long a name waits for a new device

const byId = new Map(), byName = new Map(), byKey = new Map();
const state = { kept: false, trouble: null, ready: false, saved: 0 };

const print = key => crypto.createHash('sha256').update(String(key)).digest('hex');
const goodKey = key => typeof key === 'string' && /^[0-9a-f]{48}$/.test(key);

/** Two names count as the same when people would read them as the same: big or small letters, spaces, dots, 0 and O, 1 and l and I. */
function fold(name) { return String(name).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/0/g, 'o').replace(/[1i]/g, 'l'); }

const letters = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
function newId() {
  for (;;) {
    let s = 'DD-';
    for (let i = 0; i < 10; i++) s += letters[crypto.randomInt(letters.length)];
    if (!byId.has(s)) return s;
  }
}

function add(p) { byId.set(p.id, p); byName.set(fold(p.name), p); if (p.key) byKey.set(p.key, p); }
function drop(p) { byId.delete(p.id); if (byName.get(fold(p.name)) === p) byName.delete(fold(p.name)); if (byKey.get(p.key) === p) byKey.delete(p.key); }

const find = key => goodKey(key) ? byKey.get(print(key)) || null : null;
const named = name => byName.get(fold(name)) || null;
const get = id => byId.get(id) || null;
const all = () => [...byId.values()];

/**
 * Somebody wants to play under this name. who: the player they already are, or null. key: the one on their device, if any.
 * Gives back { player, key } (key only when they get a new one) or { why }.
 */
function claim(name, who, key) {
  const owner = named(name);
  if (!fold(name)) return { why: 'letters' };
  if (who) {
    if (owner && owner !== who) return { why: 'taken' };
    if (who.name !== name) { byName.delete(fold(who.name)); who.name = name; byName.set(fold(name), who); touch(who); }
    return { player: who };
  }
  if (owner) {
    // the owner of the server let this name move to a new device
    if (!owner.open || Date.now() > owner.open) return { why: 'taken' };
    byKey.delete(owner.key);
    const fresh = crypto.randomBytes(24).toString('hex');
    owner.key = print(fresh); owner.open = 0; byKey.set(owner.key, owner); touch(owner);
    return { player: owner, key: fresh };
  }
  // a device that was known before the list got lost keeps its key
  const mine = goodKey(key) ? key : crypto.randomBytes(24).toString('hex');
  const p = { id: newId(), name, key: print(mine), gifts: [], made: Date.now(), open: 0, changed: 0 };
  add(p); touch(p);
  return { player: p, key: mine };
}

function give(p, item) { if (!p.gifts.includes(item)) { p.gifts.push(item); p.gifts.sort((a, b) => a - b); touch(p); } }
function take(p, item) { const i = p.gifts.indexOf(item); if (i >= 0) { p.gifts.splice(i, 1); touch(p); } }
function letMove(p) { p.open = Date.now() + HANDOVER; touch(p); }
function remove(p) { drop(p); gone.set(p.id, Date.now()); touch(null); }

// ---------------------------------------------------------------- keeping it

const gone = new Map();                                       // who was removed, and when
let sha = null, timer = null, last = 0, busy = null, dirty = false;

function touch(p) {
  if (p) p.changed = Date.now();
  dirty = true;
  if (!state.kept || timer) return;
  timer = setTimeout(() => { timer = null; save(); }, Math.max(SAVE_AFTER, last + SAVE_EVERY - Date.now()));
}

const url = path => `${API}/repos/${REPO}${path}`;
function ask(path, options = {}) {
  return fetch(url(path), {
    ...options, signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + TOKEN, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'dunk-dynasty-server', ...(options.headers || {}) }
  });
}

function put(list) {                                          // what stands in the file, or comes back from it after somebody else wrote it
  for (const q of list.gone || []) { const p = byId.get(q.id); if (p && p.changed <= q.at) drop(p); if (!(gone.get(q.id) >= q.at)) gone.set(q.id, q.at); }
  for (const q of list.players || []) {
    if (!q || typeof q.id !== 'string' || typeof q.name !== 'string' || typeof q.key !== 'string') continue;
    const was = byId.get(q.id);
    if (gone.get(q.id) >= (q.changed || 0) || was && was.changed >= (q.changed || 0)) continue;
    if (was) drop(was);
    const other = byName.get(fold(q.name));
    if (other) { if ((other.made || 0) <= (q.made || 0)) continue; drop(other); }          // whoever had the name first keeps it
    add({ id: q.id, name: q.name, key: q.key, gifts: (q.gifts || []).filter(Number.isInteger), made: q.made || 0, open: q.open || 0, changed: q.changed || 0 });
  }
}

async function read() {
  const r = await ask('/contents/' + FILE);
  if (r.status === 404) { sha = null; return; }
  if (!r.ok) throw new Error('GitHub answered ' + r.status);
  const f = await r.json();
  let text = f.encoding === 'base64' ? Buffer.from(f.content, 'base64').toString('utf8') : null;
  if (text === null) { const raw = await ask('/contents/' + FILE, { headers: { Accept: 'application/vnd.github.raw+json' } }); if (!raw.ok) throw new Error('GitHub answered ' + raw.status); text = await raw.text(); }
  put(JSON.parse(text));
  sha = f.sha;
}

async function start() {
  if (!TOKEN || !REPO) {
    state.trouble = 'Names and gifts are forgotten when the server sleeps. Add PLAYERS_REPO and GITHUB_TOKEN on Render, as README.md says.';
    state.ready = true; return;
  }
  for (let tries = 0; ; tries++) {
    try {
      const r = await ask('');
      if (r.status === 401) throw Object.assign(new Error('GitHub does not know the token. Make a new one and put it into GITHUB_TOKEN.'), { final: true });
      if (r.status === 404 || r.status === 403) throw Object.assign(new Error('GitHub does not show the repository in PLAYERS_REPO to this token. Check the name, and that the token may use that repository.'), { final: true });
      if (!r.ok) throw new Error('GitHub answered ' + r.status);
      // the ids are nobody's business
      if ((await r.json()).private !== true) throw Object.assign(new Error('The repository in PLAYERS_REPO is public, so everybody could read the ids. Make it private on GitHub.'), { final: true });
      await read();
      state.kept = true; state.trouble = null; state.ready = true;
      if (dirty) touch(null);
      return;
    } catch (e) {
      state.trouble = e.message;
      // better no names at all than a fresh list written over the real one
      if (e.final || tries >= 4) { state.ready = true; state.broken = true; console.error('players are not loaded:', e.message); setTimeout(() => { state.broken = false; start(); }, 120000).unref(); return; }
      await new Promise(ok => setTimeout(ok, 1500 * (tries + 1)));
    }
  }
}

function save() {
  if (!state.kept || !dirty) return Promise.resolve();
  if (busy) return busy.then(save);
  busy = (async () => {
    last = Date.now();
    for (let tries = 0; tries < 3; tries++) {
      dirty = false;
      const text = JSON.stringify({ about: 'The players of Dunk Dynasty. The server writes this file. Keep this repository private.', players: all(), gone: [...gone].filter(([, at]) => Date.now() - at < 90 * 24 * 3600 * 1000).map(([id, at]) => ({ id, at })) }, null, 1);
      try {
        const r = await ask('/contents/' + FILE, { method: 'PUT', body: JSON.stringify({ message: 'players', content: Buffer.from(text).toString('base64'), ...(sha ? { sha } : {}) }) });
        if (r.ok) { sha = (await r.json()).content.sha; state.trouble = null; state.saved = Date.now(); return; }
        // another copy of this server wrote it in the meantime, as happens while a new version goes live
        if (r.status === 409 || r.status === 422) { dirty = true; await read(); continue; }
        throw new Error(r.status === 401 ? 'GitHub does not take the token any more. Make a new one and put it into GITHUB_TOKEN.' : 'GitHub answered ' + r.status + ' when saving');
      } catch (e) { dirty = true; state.trouble = e.message; console.error('players are not saved:', e.message); break; }
    }
    if (dirty && !timer) timer = setTimeout(() => { timer = null; save(); }, 30000);
  })().finally(() => { busy = null; });
  return busy;
}

/** The server stops: write down what is new. */
async function stop() { clearTimeout(timer); timer = null; if (busy) await busy; await save(); }

module.exports = { state, start, stop, find, named, get, all, claim, give, take, letMove, remove, fold };
