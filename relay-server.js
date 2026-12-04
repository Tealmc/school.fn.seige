// Battle Royale party relay. Zero dependencies: run with `node relay-server.js`.
// Players create a party code, friends join with it, and the server passes messages between them.
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const ROOM_IDLE_MS = 15 * 60 * 1000;
const POLL_MS = 25000;
const rooms = new Map(); // code -> { host, members: Map(id -> { queue, waiter }), touched }

const newId = () => crypto.randomBytes(8).toString('hex');
const newCode = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += alphabet[crypto.randomInt(alphabet.length)];
    if (!rooms.has(c)) return c;
  }
};

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 200000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}

function deliver(room, id, event) {
  const m = room.members.get(id);
  if (!m) return;
  m.queue.push(event);
  if (m.waiter) m.waiter(flush(m));
}

function flush(m) {
  const q = m.queue;
  m.queue = [];
  return q;
}

function removeMember(code, id) {
  const room = rooms.get(code);
  if (!room || !room.members.has(id)) return;
  room.members.delete(id);
  if (id === room.host) {
    // host left: tell everyone and close the party
    for (const other of room.members.keys()) deliver(room, other, { t: 'left', id });
    rooms.delete(code);
  } else {
    deliver(room, room.host, { t: 'left', id });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const url = new URL(req.url, 'http://relay');

  if (req.method === 'POST' && url.pathname === '/room') {
    const code = newCode();
    const id = newId();
    rooms.set(code, { host: id, members: new Map([[id, { queue: [], waiter: null }]]), touched: Date.now() });
    return send(res, 200, { room: code, id });
  }

  if (req.method === 'POST' && url.pathname === '/join') {
    const body = await readBody(req);
    const code = String(body.room || '').toUpperCase();
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: 'No party with that code' });
    if (room.members.size >= 8) return send(res, 409, { error: 'Party is full' });
    const id = newId();
    room.members.set(id, { queue: [], waiter: null });
    room.touched = Date.now();
    deliver(room, room.host, { t: 'peer', id });
    return send(res, 200, { room: code, id, hostId: room.host });
  }

  if (req.method === 'POST' && url.pathname === '/send') {
    const body = await readBody(req);
    const room = rooms.get(body.room);
    if (!room || !room.members.has(body.id)) return send(res, 404, { error: 'Not in party' });
    room.touched = Date.now();
    deliver(room, body.to, { t: 'msg', from: body.id, data: String(body.data || '') });
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/leave') {
    const body = await readBody(req);
    removeMember(body.room, body.id);
    return send(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/poll') {
    const room = rooms.get(url.searchParams.get('room'));
    const id = url.searchParams.get('id');
    const m = room && room.members.get(id);
    if (!m) return send(res, 404, { error: 'Not in party' });
    room.touched = Date.now();
    if (m.queue.length) return send(res, 200, flush(m));
    let done = false;
    const finish = (events) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (m.waiter === finish) m.waiter = null;
      send(res, 200, events);
    };
    m.waiter = finish;
    const timer = setTimeout(() => finish([]), POLL_MS);
    req.on('close', () => { done = true; clearTimeout(timer); if (m.waiter === finish) m.waiter = null; });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { ok: true, rooms: rooms.size });
  send(res, 404, { error: 'Unknown route' });
});

// close parties nobody has used for a while
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) if (now - room.touched > ROOM_IDLE_MS) rooms.delete(code);
}, 60000).unref();

server.listen(PORT, () => console.log('Party relay listening on port ' + PORT));
