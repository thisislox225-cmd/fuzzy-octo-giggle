// Canopy Tag relay: passes messages between headsets that share a room code.
// It stores nothing and logs no names.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOM_SIZE = 10;
const MAX_ROOMS = 200;
const MAX_BYTES = 2048;
const MAX_PER_SECOND = 60;
const SILENCE_MS = 15000; // a headset that stops talking (asleep) is dropped

const rooms = new Map(); // code -> Map(id -> socket)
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
  socket.last = Date.now();
  socket.count = 0;
  socket.on('message', (data, isBinary) => {
    socket.last = Date.now();
    if (isBinary || ++socket.count > MAX_PER_SECOND) return;
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.t === 'join') {
      if (!socket.room) join(socket, message.room);
      return;
    }
    const room = rooms.get(socket.room);
    if (!room) return;
    message.id = socket.id; // nobody can pretend to be someone else
    if (message.t === 's') {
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
