// Battle Royale party + friends relay. Zero dependencies: run with `node relay-server.js`.
// Parties: players join with a room code. Friends: players are found by their player ID,
// and invites / join requests are delivered to their inbox.
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const ROOM_IDLE_MS = 15 * 60 * 1000;
const PLAYER_IDLE_MS = 30 * 60 * 1000;
const POLL_MS = 25000;
const rooms = new Map();   // code -> { host, hostPid, members: Map(id -> box), touched }
const players = new Map(); // player id -> { name, box, touched }
// box = { queue: [], waiter: null }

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

function flush(box) {
  const q = box.queue;
  box.queue = [];
  return q;
}

// deliver an event to a box; wakes a waiting long-poll if there is one
function pushTo(box, event) {
  box.queue.push(event);
  if (box.waiter) box.waiter(flush(box));
}

// long-poll: answer now if there is mail, otherwise wait up to POLL_MS
function longPoll(req, res, box) {
  if (box.queue.length) return send(res, 200, flush(box));
  let done = false;
  const finish = (events) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (box.waiter === finish) box.waiter = null;
    send(res, 200, events);
  };
  box.waiter = finish;
  const timer = setTimeout(() => finish([]), POLL_MS);
  req.on('close', () => { done = true; clearTimeout(timer); if (box.waiter === finish) box.waiter = null; });
}

function getPlayer(pid) {
  let p = players.get(pid);
  if (!p) { p = { name: 'Player', box: { queue: [], waiter: null }, touched: Date.now() }; players.set(pid, p); }
  p.touched = Date.now();
  return p;
}

function removeMember(code, id) {
  const room = rooms.get(code);
  if (!room || !room.members.has(id)) return;
  room.members.delete(id);
  if (id === room.host) {
    for (const other of room.members.keys()) pushTo(room.members.get(other), { t: 'left', id });
    rooms.delete(code);
  } else {
    pushTo(room.members.get(room.host), { t: 'left', id });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const url = new URL(req.url, 'http://relay');

  // ----- friends: register a player ID and read its inbox -----
  if (req.method === 'POST' && url.pathname === '/register') {
    const body = await readBody(req);
    const pid = String(body.pid || '').toUpperCase();
    if (!/^BR-[A-Z0-9]{6}$/.test(pid)) return send(res, 400, { error: 'Bad player ID' });
    const p = getPlayer(pid);
    if (body.name) p.name = String(body.name).slice(0, 20);
    return send(res, 200, { ok: true });
  }

  // friends online status: a player counts as online if they checked in within the last 60 seconds
  if (req.method === 'GET' && url.pathname === '/presence') {
    const ids = String(url.searchParams.get('pids') || '').toUpperCase().split(',').filter(Boolean).slice(0, 50);
    const now = Date.now();
    const out = {};
    for (const pid of ids) {
      const p = players.get(pid);
      out[pid] = !!(p && now - p.touched < 60000);
    }
    return send(res, 200, out);
  }

  if (req.method === 'GET' && url.pathname === '/inbox') {
    const pid = String(url.searchParams.get('pid') || '').toUpperCase();
    if (!players.has(pid)) return send(res, 404, { error: 'Register first' });
    const p = getPlayer(pid);
    p.touched = Date.now();
    return longPoll(req, res, p.box);
  }

  // invite a friend to a party, or send a join request to a party host
  if (req.method === 'POST' && url.pathname === '/mail') {
    const body = await readBody(req);
    const to = String(body.to || '').toUpperCase();
    const from = String(body.from || '').toUpperCase();
    const target = players.get(to);
    if (!target) return send(res, 404, { error: 'That player is not online. Ask them to open the game first.' });
    const sender = players.get(from);
    const name = (sender && sender.name) || String(body.name || 'Player').slice(0, 20);
    pushTo(target.box, { t: 'mail', kind: body.kind === 'request' ? 'request' : 'invite', from, name, room: String(body.room || '') });
    return send(res, 200, { ok: true });
  }

  // join request sent with a party code: goes to that party's host
  if (req.method === 'POST' && url.pathname === '/request') {
    const body = await readBody(req);
    const room = rooms.get(String(body.room || '').toUpperCase());
    if (!room) return send(res, 404, { error: 'No party with that code' });
    const from = String(body.from || '').toUpperCase();
    const sender = players.get(from);
    const name = (sender && sender.name) || String(body.name || 'Player').slice(0, 20);
    // the request goes to the host's player inbox (the friends inbox), not the party channel
    const hostPlayer = players.get(room.hostPid);
    if (hostPlayer) pushTo(hostPlayer.box, { t: 'mail', kind: 'request', from, name, room: room.code });
    else return send(res, 404, { error: 'The host is not online' });
    return send(res, 200, { ok: true });
  }

  // ----- parties -----
  if (req.method === 'POST' && url.pathname === '/room') {
    const body = await readBody(req);
    const code = newCode();
    const id = newId();
    const hostPid = String(body.pid || '').toUpperCase();
    rooms.set(code, { code, host: id, hostPid, members: new Map([[id, { queue: [], waiter: null }]]), touched: Date.now() });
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
    pushTo(room.members.get(room.host), { t: 'peer', id });
    return send(res, 200, { room: code, id, hostId: room.host });
  }

  if (req.method === 'POST' && url.pathname === '/send') {
    const body = await readBody(req);
    const room = rooms.get(body.room);
    if (!room || !room.members.has(body.id)) return send(res, 404, { error: 'Not in party' });
    room.touched = Date.now();
    const target = room.members.get(body.to);
    if (target) pushTo(target, { t: 'msg', from: body.id, data: String(body.data || '') });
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
    return longPoll(req, res, m);
  }

  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { ok: true, rooms: rooms.size, players: players.size });
  send(res, 404, { error: 'Unknown route' });
});

// tidy up idle parties and players
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) if (now - room.touched > ROOM_IDLE_MS) rooms.delete(code);
  for (const [pid, p] of players) if (now - p.touched > PLAYER_IDLE_MS) players.delete(pid);
}, 60000).unref();

server.listen(PORT, () => console.log('Party relay listening on port ' + PORT));
