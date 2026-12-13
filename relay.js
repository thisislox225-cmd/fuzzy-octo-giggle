// Canopy Tag relay: passes messages between headsets that share a room code.
// Names are logged only when someone is reported.
// Bans are kept in memory only, so a restart clears them.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOM_SIZE = 10;
const MAX_ROOMS = 200;
const MAX_BYTES = 2048;
const MAX_PER_SECOND = 60;
const SILENCE_MS = 15000; // a headset that stops talking (asleep) is dropped

// Who may ban: players whose PlayFab Read Only Data lists one of these.
// Only the title owner can edit that data, so a changed game cannot fake it.
const PLAYFAB_URL = process.env.PLAYFAB_URL || 'https://B7493.playfabapi.com';
const MOD_ITEMS = ['admin_badge', 'mod_stick'];
const OWNER_ITEMS = ['owner_gun']; // only the owner's account has this
const BAN_MS = 24 * 60 * 60 * 1000;

const rooms = new Map(); // code -> Map(id -> socket)
const bans = new Map(); // 'd:install' or 'p:playfabId' -> when it ends
let nextId = 1;

const server = http.createServer((req, res) => {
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

const isBanned = (socket) => keysOf(socket).some((key) => bans.get(key) > Date.now());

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
  for (const key of keysOf(target)) bans.set(key, Date.now() + BAN_MS);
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
      return;
    }
    if (message.t === 'report') {
      report(socket, room, message.target);
      return;
    }
    message.id = socket.id; // nobody can pretend to be someone else
    if (message.t === 's') {
      if (typeof message.n === 'string') socket.name = message.n.slice(0, 12);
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
