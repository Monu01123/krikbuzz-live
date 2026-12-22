import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

const origin = process.argv[2] || 'http://127.0.0.1:3000';
const api = new URL('/api/matches/demo/', origin);
const health = await fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(10_000) });
assert.equal((await health.json()).status, 'ok');
const snapshot = async () => (await fetch(new URL('state', api), { signal: AbortSignal.timeout(10_000) })).json();

const sockets = [];
let worst = 0;
function connect(since) {
  const url = new URL('/ws', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('matchId', 'demo');
  url.searchParams.set('since', since);
  const ws = new WebSocket(url, { handshakeTimeout: 8000 });
  sockets.push(ws);
  const balls = [];
  let ready = false;
  let failure;
  ws.on('error', error => { failure = error; });
  ws.on('message', raw => {
    const event = JSON.parse(raw);
    if (event.type === 'ready') ready = true;
    if (event.type === 'ball') balls.push({ ...event, received: Date.now(), live: ready });
  });
  return { ws, balls, ready: () => ready, error: () => failure };
}

async function waitFor(predicate, clients) {
  const until = Date.now() + 20_000;
  while (!predicate()) {
    for (const client of clients) if (client.error()) throw client.error();
    if (Date.now() > until) throw new Error('Timed out waiting for live delivery or replay');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

try {
  const { match, aiEnabled } = await snapshot();
  const clients = Array.from({ length: 50 }, () => connect(match.seq));
  await waitFor(() => clients.every(client => client.ready()), clients);
  const sharedStart = clients[0].balls.filter(ball => ball.live).at(-1)?.seq ?? match.seq;
  await waitFor(() => clients.every(client => client.balls.some(ball => ball.seq >= sharedStart + 3)), clients);
  for (let seq = sharedStart + 1; seq <= sharedStart + 3; seq++) {
    for (const client of clients) {
      const event = client.balls.find(ball => ball.seq === seq);
      assert.ok(event, 'A client missed sequence ' + seq);
      const latency = event.received - event.createdAt;
      worst = Math.max(latency, worst);
      assert.ok(latency < 1000 && latency > -1000, 'Delivery missed its 1 s budget. Check clock sync too.');
    }
  }
  const last = clients[0].balls.at(-1).seq;
  clients[0].ws.close();
  await waitFor(() => clients[1].balls.at(-1).seq >= last + 2, [clients[1]]);
  const reconnected = connect(last);
  await waitFor(() => reconnected.ready() && reconnected.balls.some(ball => ball.live), [reconnected]);
  for (const [index, ball] of reconnected.balls.entries()) assert.equal(ball.seq, last + index + 1);
  assert.ok(reconnected.balls.filter(ball => !ball.live).length >= 2, 'Reconnect did not replay missed balls');
  const replay = await (await fetch(new URL('balls?since=' + last, api))).json();
  assert.ok(replay.balls.length >= 2);
  assert.ok(replay.balls.every((ball, index) => ball.seq === last + index + 1));
  console.log('PASS: 50 clients received 3 deliveries each. Slowest measured delivery: ' + worst + ' ms.');
  console.log('PASS: WebSocket reconnect replayed ' + reconnected.balls.filter(ball => !ball.live).length
    + ' missed deliveries in order before live; HTTP replay is contiguous.');
  console.log('AI provider configured: ' + aiEnabled);
} finally {
  for (const socket of sockets) socket.terminate();
}
