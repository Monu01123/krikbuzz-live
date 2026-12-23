import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

const args = process.argv.slice(2);
const origin = args.find(argument => !argument.startsWith('--')) || 'http://127.0.0.1:3000';
const requireAi = args.includes('--require-ai');
const requireVoice = args.includes('--require-voice');
const api = new URL('/api/matches/demo/', origin);
const healthUrl = new URL('/api/health', origin);
const clockBounds = [];
for (let sample = 0; sample < 3; sample++) {
  const started = Date.now();
  const health = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal((await health.json()).status, 'ok');
  const serverTime = Number(health.headers.get('X-Krikbuzz-Time'));
  if (Number.isSafeInteger(serverTime) && serverTime > 0) clockBounds.push(serverTime - started);
}
const offsetBound = clockBounds.length ? Math.min(...clockBounds) : 0;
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

async function verifyHostedAi(firstSeq, lastSeq) {
  const deadline = Date.now() + 30_000;
  const expected = lastSeq - firstSeq + 1;
  while (Date.now() < deadline) {
    const { balls } = await snapshot();
    const checked = balls.filter(ball => ball.seq >= firstSeq && ball.seq <= lastSeq);
    assert.ok(checked.every(ball => ball.commentarySource !== 'scorecard'),
      'A fresh ball fell back to scorecard commentary. Check Ollama and its logs.');
    if (checked.filter(ball => ball.commentarySource === 'ai').length === expected) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert.ok(Date.now() < deadline, 'AI commentary did not catch up with the live balls.');

  const response = await fetch(new URL('ask', api), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Which batter has contributed the most with the bat?' }),
    signal: AbortSignal.timeout(25_000),
  });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(answer.classifiedBy, 'ai', 'The paraphrased question did not use the AI classifier.');
  assert.equal(answer.source, 'scorecard');
  assert.ok(Number.isSafeInteger(answer.seq) && answer.seq >= lastSeq, 'The answer was not grounded in the reported match.');
  console.log('PASS: fresh balls received AI commentary and AI Ask returned a scorecard-grounded answer.');
}

try {
  const { match, aiEnabled, voiceEnabled } = await snapshot();
  if (requireAi) assert.equal(aiEnabled, true, 'The deployed app must configure an AI provider.');
  if (requireVoice) assert.equal(voiceEnabled, true, 'The deployed app must load the speech model files.');
  const clients = Array.from({ length: 50 }, () => connect(match.seq));
  await waitFor(() => clients.every(client => client.ready()), clients);
  const sharedStart = Math.max(match.seq, ...clients.map(client => client.balls.at(-1)?.seq ?? match.seq));
  await waitFor(() => clients.every(client => client.balls.some(ball => ball.seq >= sharedStart + 3)), clients);
  for (let seq = sharedStart + 1; seq <= sharedStart + 3; seq++) {
    for (const client of clients) {
      const event = client.balls.find(ball => ball.seq === seq);
      assert.ok(event, 'A client missed sequence ' + seq);
      assert.equal(event.live, true, 'Latency must be measured on a live delivery.');
      const latency = event.received - event.createdAt + offsetBound;
      worst = Math.max(latency, worst);
      assert.ok(latency < 1000 && latency > -1000,
        'Sequence ' + seq + ' had a delivery time of ' + latency + ' ms. Check the network and clock sync.');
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
  console.log('PASS: 50 clients received 3 deliveries each. '
    + (clockBounds.length ? 'Slowest delivery upper bound: ' : 'Slowest measured delivery: ') + worst + ' ms.');
  console.log('PASS: WebSocket reconnect replayed ' + reconnected.balls.filter(ball => !ball.live).length
    + ' missed deliveries in order before live; HTTP replay is contiguous.');
  console.log('AI provider configured: ' + aiEnabled);
  if (requireAi) await verifyHostedAi(sharedStart + 1, sharedStart + 3);
  if (requireVoice) console.log('PASS: speech model is installed on the deployment.');
} finally {
  for (const socket of sockets) socket.terminate();
}
