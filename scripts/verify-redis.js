import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import { createApp } from '../src/server.js';

const fixture = { batRuns: 1, extraRuns: 0, wicket: false, kind: 'single' };

async function serveFixture() {
  const app = await createApp({
    env: process.env, interval: process.env.SIMULATOR_ENABLED === '1' ? 0 : 100,
    outcome: () => fixture,
  });
  process.once('disconnect', () => app.close());
  process.on('message', ({ count, dropFirst }) => {
    let ball;
    for (let index = 0; index < count; index++) {
      ball = dropFirst && index === 0 ? app.store.addBall(fixture, false) : app.simulate();
    }
    process.send({ seq: ball.seq });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  process.send({ origin: 'http://127.0.0.1:' + app.server.address().port, pid: process.pid });
}

async function verify() {
  const temp = await mkdtemp(join(tmpdir(), 'krikbuzz-redis-'));
  const channel = 'krikbuzz:verify:' + randomUUID();
  const url = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  const children = [];
  const clients = [];
  const probe = createClient({ url, socket: { connectTimeout: 3000, reconnectStrategy: false } });
  const monitor = probe.duplicate();
  for (const client of [probe, monitor]) client.on('error', error => console.error('Redis:', error.message));

  async function start(primary) {
    const child = fork(fileURLToPath(import.meta.url), [], {
      env: {
        ...process.env, DB_PATH: join(temp, 'match.sqlite'), REDIS_URL: url, REDIS_CHANNEL: channel,
        SIMULATOR_ENABLED: primary ? '1' : '0', LLM_PROVIDER: 'openai-compatible',
        LLM_API_KEY: '', GROQ_API_KEY: '', LLM_BASE_URL: '', REQUIRE_LLM: '0',
        ADMIN_EMAIL: '', ADMIN_PASSWORD: '',
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    const deadline = AbortSignal.timeout(8000);
    const [{ origin, pid }] = await Promise.race([
      once(child, 'message', { signal: deadline }),
      once(child, 'exit', { signal: deadline }).then(([code]) => {
        throw new Error('Hub process exited before listening with code ' + code);
      }),
    ]);
    return { child, origin, pid };
  }

  function connect(hub, since) {
    const endpoint = new URL('/ws', hub.origin);
    endpoint.protocol = 'ws:';
    endpoint.search = new URLSearchParams({ matchId: 'demo', since });
    const socket = new WebSocket(endpoint);
    const client = { socket, frames: [], error: null };
    clients.push(client);
    socket.on('error', error => { client.error = error; });
    socket.on('message', raw => client.frames.push({ event: JSON.parse(raw), receivedAt: Date.now() }));
    return client;
  }

  async function waitFor(check, label) {
    const deadline = Date.now() + 8000;
    while (!check()) {
      for (const client of clients) if (client.error) throw client.error;
      if (Date.now() > deadline) assert.fail('Timed out waiting for ' + label);
      await sleep(10);
    }
  }

  async function produce(hub, count, dropFirst = false) {
    const result = once(hub.child, 'message', { signal: AbortSignal.timeout(8000) });
    hub.child.send({ count, dropFirst });
    const [{ seq }] = await result;
    return seq;
  }

  async function request(hub, path, data, token) {
    const headers = data === undefined ? {} : { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(new URL(path, hub.origin), {
      method: data === undefined ? 'GET' : 'POST', headers,
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, data: await response.json() };
  }

  const balls = client => client.frames.filter(frame => frame.event.type === 'ball');
  const ready = client => client.frames.findIndex(frame => frame.event.type === 'ready');
  const sequence = client => balls(client).map(frame => frame.event.seq);

  try {
    await probe.connect();
    const [first, second] = await Promise.all([start(true), start(false)]);
    assert.notEqual(first.pid, second.pid);
    assert.equal((await probe.pubSubNumSub(channel))[channel], 2, 'Expected two independent Redis subscribers.');
    const published = [];
    await monitor.connect();
    await monitor.subscribe(channel, raw => {
      const { event } = JSON.parse(raw);
      if (event.type === 'ball') published.push(event.seq);
    });

    const left = Array.from({ length: 25 }, () => connect(first, 0));
    const right = Array.from({ length: 25 }, () => connect(second, 0));
    await waitFor(() => clients.every(client => ready(client) !== -1), '50 ready clients');
    assert.ok(clients.every(client => client.frames[ready(client)].event.lastSeq === 0));
    let worst = 0;
    for (let expected = 1; expected <= 3; expected++) {
      assert.equal(await produce(first, 1), expected);
      await waitFor(() => published.includes(expected) && clients.every(client => sequence(client).includes(expected)),
        'Redis fan-out of ball ' + expected);
      const reference = balls(left[0]).at(-1).event;
      for (const client of clients) {
        const latest = balls(client).at(-1);
        assert.deepEqual(latest.event, reference);
        worst = Math.max(worst, latest.receivedAt - reference.createdAt);
      }
    }
    assert.ok(worst < 1000, 'Fan-out exceeded 1 s.');
    assert.deepEqual(published, [1, 2, 3]);
    console.log('PASS Redis published the same three balls to 25 clients on each of two processes. Maximum latency: ' + worst + ' ms.');

    const migrating = left[0];
    const lastSeen = sequence(migrating).at(-1);
    const disconnected = once(migrating.socket, 'close');
    migrating.socket.close();
    await disconnected;

    const missed = 140;
    const afterBurst = await produce(first, missed, true);
    assert.equal(afterBurst, lastSeen + missed);
    const expectedReplay = Array.from({ length: missed }, (_, index) => lastSeen + index + 1);
    await waitFor(() => published.includes(afterBurst) && sequence(right[0]).at(-1) === afterBurst,
      'remaining live clients to reach ' + afterBurst);
    assert.equal(published.includes(lastSeen + 1), false, 'Fixture should drop the first Redis notification.');
    assert.deepEqual(sequence(right[0]).slice(-missed), expectedReplay);
    console.log('PASS The next Redis notification repaired a deliberately missing ball notification from SQLite.');

    const reconnected = connect(second, lastSeen);
    await waitFor(() => ready(reconnected) !== -1, 'replay on the other process');
    assert.equal(reconnected.frames[ready(reconnected)].event.lastSeq, afterBurst);
    assert.deepEqual(reconnected.frames.slice(0, ready(reconnected)).map(frame => frame.event.seq), expectedReplay);
    assert.equal(await produce(first, 1), afterBurst + 1);
    await waitFor(() => sequence(reconnected).at(-1) === afterBurst + 1, 'first live ball after replay');
    assert.deepEqual(sequence(reconnected), [...expectedReplay, afterBurst + 1]);
    const path = '/api/matches/demo/balls?since=' + lastSeen;
    const [fromA, fromB] = await Promise.all([request(first, path), request(second, path)]);
    assert.equal(fromA.status, 200);
    assert.equal(fromB.status, 200);
    assert.deepEqual(fromA.data, fromB.data);
    assert.deepEqual(fromB.data.balls.map(ball => ball.seq), sequence(reconnected));
    console.log('PASS Reconnect moved from A to B and replayed all ' + missed + ' missed balls exactly once before live play.');

    const fan = await request(first, '/api/auth/signup', {
      email: 'redis-fan@example.test', name: 'Redis Fan', password: randomUUID(),
    });
    assert.equal(fan.status, 201);
    const chatPath = '/api/matches/demo/chat';
    for (let index = 0; index < 5; index++) {
      const hub = index % 2 ? second : first;
      assert.equal((await request(hub, chatPath, { text: 'Great match ' + index }, fan.data.token)).status, 201);
    }
    assert.equal((await request(second, chatPath, { text: 'Sixth message' }, fan.data.token)).status, 429);
    const chatCount = client => client.frames.filter(frame => frame.event.type === 'chat').length;
    await waitFor(() => chatCount(left[1]) === 5 && chatCount(right[0]) === 5, 'cross-hub chat fan-out');
    console.log('PASS Chat reached both hubs and the sixth attempt was rejected across the shared rate limit.');
  } finally {
    for (const client of clients) client.socket.terminate();
    for (const client of [monitor, probe]) if (client.isOpen) client.destroy();
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      if (child.connected) child.disconnect();
      await exited.catch(async () => {
        child.kill();
        if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      });
    }));
    for (const suffix of ['', '-wal', '-shm']) await rm(join(temp, 'match.sqlite' + suffix), { force: true });
    await rmdir(temp);
  }
}

if (process.send) await serveFixture();
else await verify();
