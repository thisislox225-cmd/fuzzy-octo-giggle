// Canopy Tag relay: passes messages between headsets that share a room code.
// Names are logged only when someone is reported.
// Bans are kept in memory only, so a restart clears them.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOM_SIZE = 10;
const MAX_ROOMS = 200;
const MAX_BYTES = 2048;
const MAX_BOTS = 45;
const MAX_PER_SECOND = 60;
const SILENCE_MS = 15000; // a headset that stops talking (asleep) is dropped

// Who may ban: players whose PlayFab Read Only Data lists one of these.
// Only the title owner can edit that data, so a changed game cannot fake it.
const PLAYFAB_URL = process.env.PLAYFAB_URL || 'https://B7493.playfabapi.com';
const MOD_ITEMS = ['admin_badge', 'mod_stick'];
const OWNER_ITEMS = ['owner_gun']; // only the owner's account has this
const BAN_MS = 24 * 60 * 60 * 1000;

const rooms = new Map(); // code -> Map(id -> socket)
const bans = new Map(); // 'd:install' or 'p:playfabId' -> { until, name }

// Reports, logs and bans are saved to a file. It only survives restarts if the
// host keeps the disk (set DATA_FILE to a path on a persistent disk).
const DATA_FILE = process.env.DATA_FILE || 'relay-data.json';
let reports = [];
let logs = [];
try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  reports = saved.reports; logs = saved.logs;
  for (const [key, value] of saved.bans) bans.set(key, value);
} catch { /* nothing saved yet */ }
let dirty = false;
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  fs.writeFile(DATA_FILE, JSON.stringify({ reports, logs, bans: [...bans] }), () => {});
}, 5000);

const idOf = (s) => s.playfabId || (s.device || '').slice(0, 12) || 'unknown';
function note(s, what) {
  logs.push({ time: Date.now(), room: s.room || '', who: idOf(s), name: s.name || 'Monkey', what });
  if (logs.length > 3000) logs.shift();
  dirty = true;
}

// Notes name changes and very fast movement (travelling and respawning also count).
function watch(s, m) {
  if (typeof m.n === 'string' && m.n.slice(0, 12) !== s.name) {
    s.name = m.n.slice(0, 12);
    note(s, 'uses the name ' + s.name);
  }
  const h = m.h, now = Date.now();
  if (!Array.isArray(h) || h.length !== 3 || !h.every(Number.isFinite)) return;
  if (s.spot && now - s.spotAt < 500) return;
  if (s.spot) {
    const speed = Math.hypot(h[0] - s.spot[0], h[1] - s.spot[1], h[2] - s.spot[2]) / ((now - s.spotAt) / 1000);
    if (speed > 15 && now - (s.fastAt || 0) > 10000) {
      s.fastAt = now;
      note(s, 'moved very fast or teleported (' + Math.round(speed) + ' m/s)');
    }
  }
  s.spot = h; s.spotAt = now;
}

function setBan(keys, name, hours) {
  // hours: 0 unbans, -1 is forever
  for (const key of keys) {
    if (hours === 0) bans.delete(key);
    else bans.set(key, { until: hours < 0 ? Number.MAX_SAFE_INTEGER : Date.now() + hours * 3600000, name });
  }
  if (hours !== 0) for (const s of wss.clients) if (!s.owner && keysOf(s).some((k) => keys.includes(k))) kick(s);
  dirty = true;
}
let nextId = 1;

// The owner's bot page, at /owner. Set OWNER_KEY (12+ characters) on the host.
const OWNER_KEY = process.env.OWNER_KEY || '';
const digest = (text) => crypto.createHash('sha256').update(String(text)).digest();
let wrong = 0; // wrong passwords this minute
setInterval(() => { wrong = 0; }, 60000);

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bot control</title>
<style>body{font:18px system-ui;max-width:420px;margin:auto;padding:16px;background:#10261c;color:#eee}
input,button{font:inherit;box-sizing:border-box;width:100%;padding:12px;margin:5px 0;border-radius:10px;border:0}
button{background:#2f7d4f;color:#fff}select{font:inherit;width:100%;padding:12px}.box{border:1px solid #4a6;border-radius:10px;padding:8px;margin:8px 0}p{overflow-wrap:anywhere}</style>
<h2>Bot control</h2>
<input id="key" type="password" placeholder="Owner password">
<input id="n" type="number" min="1" max="45" value="5"><button data-c="add">Add bots</button>
<button data-c="clear">Remove all bots</button>
<button data-c="move" data-m="0">Wander</button><button data-c="move" data-m="1">Spaz out</button>
<button data-c="move" data-m="2">Spin heads</button><button data-c="move" data-m="3">Stand still</button>
<button data-c="sound">Play sound</button>
<input id="name" maxlength="9" placeholder="Bot name tag"><button data-c="name">Set name</button>
<input id="room" maxlength="8" placeholder="Room code"><button data-c="join">Send me and bots to room</button>
<p id="out"></p>
<h2>Reports</h2><button id="load">Load / refresh reports and logs</button><div id="reports"></div>
<h2 id="title">Logs</h2><button id="all">Show all logs</button><div id="logs"></div>
<script>
const el = (id) => document.getElementById(id);
for (const b of document.querySelectorAll('button[data-c]')) b.onclick = async () => {
  try {
    const r = await fetch('/owner/cmd', { method: 'POST', body: JSON.stringify({ key: el('key').value,
      c: b.dataset.c, m: +b.dataset.m || 0, n: +el('n').value, name: el('name').value, room: el('room').value }) });
    el('out').textContent = await r.text();
  } catch { el('out').textContent = 'Could not reach the server'; }
};
let data = { reports: [], logs: [] }, only = '';
const post = async (more) => {
  const r = await fetch('/owner/cmd', { method: 'POST', body: JSON.stringify({ key: el('key').value, ...more }) });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  return text;
};
// Player names are typed by players, so they are only ever added as plain text.
const add = (parent, tag, text) => { const e = document.createElement(tag); e.textContent = text || ''; parent.append(e); return e; };
const when = (t) => new Date(t).toLocaleString();
function draw() {
  el('title').textContent = only ? 'Logs for ' + only : 'Logs';
  el('logs').replaceChildren();
  for (const l of data.logs.filter((l) => !only || l.who === only))
    add(el('logs'), 'p', when(l.time) + ' [' + l.room + '] ' + l.name + ' (' + l.who + ') ' + l.what);
  el('reports').replaceChildren();
  for (const x of data.reports) {
    const box = add(el('reports'), 'div');
    box.className = 'box';
    add(box, 'p', when(x.time) + ': ' + x.name + ' (' + x.who + ') in room ' + x.room + ', reported by ' + x.by);
    add(box, 'p', 'Status: ' + x.status + (x.banned ? ' (ban active)' : ''));
    add(box, 'button', 'See what they did').onclick = () => { only = x.who; draw(); el('title').scrollIntoView(); };
    const pick = add(box, 'select');
    for (const [hours, label] of [[1, '1 hour'], [24, '1 day'], [72, '3 days'], [168, '7 days'], [720, '30 days'], [-1, 'Forever']])
      add(pick, 'option', label).value = hours;
    const decide = (hours) => async () => {
      if (hours !== 0 && !confirm('Ban ' + x.name + '?')) return;
      try { el('out').textContent = await post({ c: 'decide', id: x.id, hours: hours ?? +pick.value }); await load(); }
      catch (e) { el('out').textContent = e.message; }
    };
    add(box, 'button', 'Ban').onclick = decide(null);
    add(box, 'button', 'They did nothing / unban').onclick = decide(0);
  }
}
async function load() {
  try { data = JSON.parse(await post({ c: 'data' })); draw(); }
  catch (e) { el('out').textContent = e.message; }
}
el('load').onclick = load;
el('all').onclick = () => { only = ''; draw(); };
</script>`;

function command(req, res) {
  let body = '';
  const reply = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(text); };
  req.on('data', (chunk) => { body += chunk; if (body.length > 2000) req.destroy(); });
  req.on('end', () => {
    if (OWNER_KEY.length < 12) return reply(403, 'Set OWNER_KEY (12+ characters) on the server first');
    if (wrong >= 10) return reply(429, 'Too many wrong passwords. Wait a minute.');
    let m;
    try { m = JSON.parse(body); } catch { return reply(400, 'Bad request'); }
    if (!m || !crypto.timingSafeEqual(digest(m.key), digest(OWNER_KEY))) { wrong++; return reply(403, 'Wrong password'); }
    if (m.c === 'data') {
      return reply(200, JSON.stringify({
        reports: reports.slice(-100).reverse().map(({ keys, ...shown }) => ({ ...shown,
          banned: keys.some((k) => bans.get(k)?.until > Date.now()) })),
        logs: logs.slice(-1500).reverse(),
      }));
    }
    if (m.c === 'decide') {
      const found = reports.find((x) => x.id === m.id);
      const hours = Number(m.hours);
      if (!found || !Number.isFinite(hours) || hours < -1 || hours > 87600) return reply(400, 'Bad request');
      if (found.protected) return reply(400, 'The owner cannot be banned');
      setBan(found.keys, found.name, hours);
      found.status = hours === 0 ? 'not guilty / unbanned' : hours < 0 ? 'banned forever' : 'banned for ' + hours + ' hours';
      logs.push({ time: Date.now(), room: '', who: found.who, name: found.name, what: 'owner decided: ' + found.status });
      return reply(200, found.name + ': ' + found.status);
    }
    if (!['add', 'clear', 'move', 'sound', 'name', 'join'].includes(m.c)) return reply(400, 'Unknown command');
    const games = [...wss.clients].filter((s) => s.owner && s.room);
    const clean = { t: 'cmd', c: m.c, m: m.m | 0, n: m.n | 0,
      name: String(m.name || '').slice(0, 9), room: String(m.room || '').slice(0, 8) };
    for (const game of games) send(game, clean);
    reply(200, games.length ? 'Sent' : 'Your game is not connected. Join a room in the game first.');
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/owner/cmd') return command(req, res);
  if (req.url === '/owner') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Canopy Tag server is running\n');
});
const wss = new WebSocketServer({ server, maxPayload: MAX_BYTES });

const send = (socket, message) => {
  // Skip a very slow connection instead of piling up messages for it.
  if (socket.readyState === 1 && socket.bufferedAmount < 65536) {
    socket.send(JSON.stringify(message));
  }
};

// The player who has been in the room longest runs the monkey.
const hostOf = (room) => room.keys().next().value;

function leave(socket) {
  const room = rooms.get(socket.room);
  if (!room || room.get(socket.id) !== socket) return;
  const wasHost = hostOf(room) === socket.id;
  note(socket, 'left the room');
  room.delete(socket.id);
  socket.room = null;
  if (room.size === 0) {
    for (const [code, value] of rooms) if (value === room) rooms.delete(code);
    return;
  }
  for (const other of room.values()) {
    send(other, { t: 'leave', id: socket.id });
    if (wasHost) send(other, { t: 'host', id: hostOf(room) });
  }
}

const keysOf = (socket) => [
  socket.device && 'd:' + socket.device,
  socket.playfabId && 'p:' + socket.playfabId,
].filter(Boolean);

const isBanned = (socket) => keysOf(socket).some((key) => bans.get(key)?.until > Date.now());

function kick(socket) {
  send(socket, { t: 'banned' });
  leave(socket);
  setTimeout(() => socket.close(), 1000); // time for the message to arrive
}

async function playfab(path, ticket, body) {
  const response = await fetch(PLAYFAB_URL + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Authorization': ticket },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('PlayFab ' + response.status);
  return (await response.json()).data;
}

// Asks PlayFab who this is. The ticket is used once and never kept or logged.
async function auth(socket, ticket) {
  if (socket.authTried || typeof ticket !== 'string' || !/^[\x21-\x7e]{10,1500}$/.test(ticket)) return;
  socket.authTried = true;
  try {
    const account = await playfab('/Client/GetAccountInfo', ticket, {});
    socket.playfabId = String(account.AccountInfo.PlayFabId);
    if (isBanned(socket)) return kick(socket);
    const data = await playfab('/Client/GetUserReadOnlyData', ticket, { Keys: ['OwnedCosmetics'] });
    const owned = String(data.Data?.OwnedCosmetics?.Value || '').split(',').map((item) => item.trim());
    socket.mod = MOD_ITEMS.some((item) => owned.includes(item));
    if (socket.mod) send(socket, { t: 'mod' });
    socket.owner = OWNER_ITEMS.some((item) => owned.includes(item));
    if (socket.owner) send(socket, { t: 'owner' });
  } catch (error) {
    console.log('PlayFab check failed: ' + error.message);
  }
}

function ban(socket, room, targetId) {
  const target = room.get(targetId);
  // Moderators and the owner (ban gun) only. Moderators cannot ban each other,
  // and nobody can ban the owner.
  if (!(socket.mod || socket.owner) || !target || target === socket || target.owner) return;
  if (target.mod && !socket.owner) return;
  note(target, 'banned for 24 hours by ' + (socket.name || 'Monkey') + ' (' + idOf(socket) + ')');
  for (const key of keysOf(target)) bans.set(key, { until: Date.now() + BAN_MS, name: target.name || 'Monkey' });
  console.log('A player was banned');
  kick(target);
  send(socket, { t: 'didban', target: targetId });
}

// Writes a report to the server log, where only the server's owner can read it.
function report(socket, room, targetId) {
  const target = room.get(targetId);
  if (!target || target === socket || socket.reported.has(targetId) || socket.reported.size >= 10) return;
  socket.reported.add(targetId);
  const who = (s) => JSON.stringify(s.name || 'Monkey') + ' (PlayFab ' + (s.playfabId || 'unknown') + ')';
  console.log('REPORT room ' + socket.room + ': ' + who(target) + ' reported by ' + who(socket));
  send(socket, { t: 'reported', target: targetId });
  note(target, 'was reported by ' + (socket.name || 'Monkey') + ' (' + idOf(socket) + ')');
  reports.push({ id: crypto.randomUUID(), time: Date.now(), room: socket.room, name: target.name || 'Monkey',
    who: idOf(target), by: (socket.name || 'Monkey') + ' (' + idOf(socket) + ')',
    keys: keysOf(target), protected: !!target.owner, status: 'waiting' });
  if (reports.length > 300) reports.shift();
}

function join(socket, code) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!code) return;
  let room = rooms.get(code);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) return send(socket, { t: 'full' });
    room = new Map();
    rooms.set(code, room);
  }
  if (room.size >= ROOM_SIZE) return send(socket, { t: 'full' });
  socket.room = code;
  socket.id = nextId++;
  const peers = [...room.keys()];
  room.set(socket.id, socket);
  send(socket, { t: 'welcome', id: socket.id, host: hostOf(room), peers });
  for (const [id, other] of room) if (id !== socket.id) send(other, { t: 'join', id: socket.id });
  note(socket, 'joined the room');
}

wss.on('connection', (socket) => {
  socket.room = null;
  socket.reported = new Set();
  socket.last = Date.now();
  socket.count = 0;
  socket.on('message', (data, isBinary) => {
    socket.last = Date.now();
    if (isBinary || ++socket.count > MAX_PER_SECOND) return;
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.t === 'join') {
      if (socket.room) return;
      if (typeof message.d === 'string' && /^[a-f0-9]{64}$/.test(message.d)) socket.device = message.d;
      if (isBanned(socket)) return kick(socket);
      join(socket, message.room);
      return;
    }
    const room = rooms.get(socket.room);
    if (!room) return;
    if (message.t === 'auth') {
      auth(socket, message.ticket);
      return;
    }
    if (message.t === 'ban') {
      ban(socket, room, message.target);
      return;
    }
    if (message.t === 'shoot') {
      const target = room.get(message.target);
      const now = Date.now();
      if (!socket.owner || !target || target === socket || now - (socket.lastShot || 0) < 300) return;
      socket.lastShot = now;
      send(target, { t: 'shot', id: socket.id });
      for (const other of room.values()) send(other, { t: 'splat', target: message.target });
      note(target, 'was shot by the owner');
      return;
    }
    if (message.t === 'report') {
      report(socket, room, message.target);
      return;
    }
    if (message.t === 'b') {
      // Bots: only the owner's (checked with PlayFab) are passed on.
      const list = message.p;
      if (!socket.owner || !Array.isArray(list) || list.length > MAX_BOTS) return;
      if (!list.every((b) => Array.isArray(b) && b.length === 4 && b.every(Number.isInteger))) return;
      const clean = { t: 'b', id: socket.id, m: message.m | 0, s: message.s | 0, p: list,
        n: String(message.n || '').slice(0, 9) };
      for (const [id, other] of room) if (id !== socket.id) send(other, clean);
      return;
    }
    message.id = socket.id; // nobody can pretend to be someone else
    if (message.t === 's') {
      watch(socket, message);
      for (const [id, other] of room) if (id !== socket.id) send(other, message);
    } else if (message.t === 'g' && hostOf(room) === socket.id) {
      for (const [id, other] of room) if (id !== socket.id) send(other, message);
    } else if (message.t === 'seen') {
      const host = room.get(hostOf(room));
      if (host !== socket) send(host, message);
    }
  });
  socket.on('close', () => leave(socket));
  socket.on('error', () => socket.terminate());
});

setInterval(() => { for (const socket of wss.clients) socket.count = 0; }, 1000);
setInterval(() => {
  const now = Date.now();
  for (const socket of wss.clients) {
    if (now - socket.last > SILENCE_MS) { leave(socket); socket.terminate(); }
  }
}, 3000);

server.listen(PORT, () => console.log('Canopy Tag relay listening on ' + PORT));
