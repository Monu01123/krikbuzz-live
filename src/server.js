import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createAi } from './ai.js';
import { createAuth } from './auth.js';
import { BUCKETS, DESCRIPTIONS, MATCH, MAX_OVERS, generateOutcome } from './cricket.js';
import { createWicketPush, parseSubscription } from './push.js';
import { connectBroker } from './redis.js';
import { HttpError, openStore } from './store.js';
import { createVoice, MAX_VOICE_BYTES } from './voice.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
  ['/voice.js', ['voice.js', 'application/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['sw.js', 'application/javascript; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function cursor(value) {
  if (value === null) return 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new HttpError(400, 'since must be a non-negative integer.');
  }
  return Number(value);
}

async function readBytes(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError(413, 'Request body is too large.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Send a JSON request body.');
  }
  const bytes = await readBytes(req, 8192);
  try {
    const value = JSON.parse(bytes.toString());
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected an object');
    return value;
  } catch {
    throw new HttpError(400, 'Send a valid JSON object.');
  }
}

function requiredText(input, max, label) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > max) {
    throw new HttpError(400, label + ' must be 1–' + max + ' characters.');
  }
  return input.trim();
}

async function openHubStore(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      return openStore(path);
    } catch (error) {
      // Starting both hubs against a new file can race the first WAL activation.
      if (error.errcode !== 5 || attempt >= 4) throw error;
      await sleep(50 * (attempt + 1));
    }
  }
}

export async function createApp({
  env = process.env, dbPath = env.DB_PATH || './data/krikbuzz.sqlite',
  interval = 2500, outcome = generateOutcome, request = fetch, sendPush,
} = {}) {
  if (env.REDIS_URL && dbPath === ':memory:') throw new Error('Redis hubs need a shared SQLite file.');
  const primary = env.SIMULATOR_ENABLED !== '0';
  const store = await openHubStore(dbPath);
  const live = new Set();
  let observedSeq = store.current().seq;
  let commentaryWork = Promise.resolve();
  let aiBusy = false;
  let closing = false;
  let commentaryRetryAt = 0;
  const pendingAlerts = new Set();
  let ai, auth, push, broker, voice;
  try {
    voice = createVoice(env);
    ai = createAi(env, request);
    auth = await createAuth(store.db, env);
    push = createWicketPush(store, env.PUSH_SUBJECT || 'mailto:dev@example.com', sendPush);
    if (env.REDIS_URL) {
      broker = await connectBroker(env.REDIS_URL, env.REDIS_CHANNEL || 'krikbuzz:demo', receive);
    }
  } catch (error) {
    store.db.close();
    throw error;
  }
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

  function fanOut(message) {
    const payload = JSON.stringify(message);
    for (const socket of live) {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256_000) socket.terminate();
      else if (message.type !== 'ball' || message.seq > socket.lastSeq) {
        socket.send(payload);
        if (message.type === 'ball') socket.lastSeq = message.seq;
      }
    }
  }

  function reconcileBalls() {
    if (closing) return;
    const through = store.current().seq;
    if (through <= observedSeq) return;
    if (!live.size) {
      observedSeq = through;
      return;
    }
    for (const ball of store.balls(observedSeq, through, 128)) {
      fanOut(ball);
      observedSeq = ball.seq;
    }
    if (observedSeq < through) setImmediate(reconcileBalls);
  }

  function receive(event) {
    if (closing) return;
    if (event.type === 'ball') {
      // Pub/sub signals a commit. Only the database supplies ordered ball frames.
      if (event.seq > observedSeq) reconcileBalls();
      if (primary) setImmediate(processCommentary);
    } else if (['chat', 'leaderboard', 'commentary', 'innings-summary'].includes(event.type)) {
      fanOut(event);
    }
  }

  function publish(message) {
    if (broker && message.type === 'ball') {
      reconcileBalls();
      broker.publish({ type: 'ball', seq: message.seq });
    } else {
      fanOut(message);
      broker?.publish(message);
    }
  }

  function processCommentary() {
    if (!primary || !ai.enabled || aiBusy || closing) return;
    const pending = store.pending();
    const pendingSummary = !pending && store.pendingSummary();
    if (!pending && !pendingSummary) return;
    aiBusy = true;
    commentaryWork = (async () => {
      if (pendingSummary) {
        let summary = { ...pendingSummary, source: 'scorecard' };
        if (Date.now() >= commentaryRetryAt) {
          try {
            summary = { ...summary, highlights: await ai.summarize(summary.highlights), source: 'ai' };
          } catch (error) {
            console.warn('Innings summary unavailable:', error.message);
          }
        }
        store.updateSummary(summary);
        publish({ type: 'innings-summary', summary });
        return;
      }
      let commentary = DESCRIPTIONS[pending.kind];
      let source = 'scorecard';
      if (Date.now() >= commentaryRetryAt) {
        try {
          const line = await ai.commentary(pending);
          if (line) {
            commentary = line;
            source = 'ai';
          }
        } catch (error) {
          commentaryRetryAt = Date.now() + 15_000;
          console.warn('Commentary unavailable:', error.message);
        }
      }
      store.updateCommentary(pending.seq, commentary, source);
      publish({ type: 'commentary', ballSeq: pending.seq, commentary, commentarySource: source });
    })().catch(error => console.error('Commentary worker:', error))
      .finally(() => {
        aiBusy = false;
        if (!closing) setImmediate(processCommentary);
      });
  }

  function simulate() {
    const ball = store.addBall(outcome(), ai.enabled);
    publish(ball);
    if (ball.overComplete || ball.score.ended) publish({ type: 'leaderboard', leaderboard: store.leaderboard() });
    if (ball.score.ended) publish({ type: 'innings-summary', summary: store.latestSummary() });
    if (ball.wicket) {
      // The committing process sends once. Relayed and replayed balls never dispatch alerts.
      const notification = new Promise(resolve => setImmediate(resolve))
        .then(() => push.notify(ball))
        .catch(error => console.warn('Wicket notification job:', error.message))
        .finally(() => pendingAlerts.delete(notification));
      pendingAlerts.add(notification);
    }
    setImmediate(processCommentary);
    return ball;
  }

  async function streamReplay(res, since) {
    const through = store.current().seq;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.write('{"balls":[');
    let after = since;
    while (after < through && !res.destroyed) {
      const batch = store.balls(after, through, 128);
      if (!batch.length) break;
      const chunk = (after === since ? '' : ',') + batch.map(ball => JSON.stringify(ball)).join(',');
      after = batch.at(-1).seq;
      if (!res.write(chunk)) {
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once('close', onClose);
        await once(res, 'drain', { signal: abort.signal }).catch(error => {
          if (error.name !== 'AbortError') throw error;
        }).finally(() => res.off('close', onClose));
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    res.end(']}');
  }

  const assets = new Map([...staticFiles].map(([route, [file, type]]) =>
    [route, [readFileSync(new URL('../public/' + file, import.meta.url)), type]]));

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; connect-src 'self' wss: ws:; style-src 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;
      const forwarded = env.TRUST_PROXY === '1' ? req.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : null;
      const ip = forwarded || req.socket.remoteAddress;
      if (method === 'GET' && assets.has(path)) {
        const [content, type] = assets.get(path);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        return res.end(content);
      }
      if (method === 'GET' && path === '/api/health') {
        res.setHeader('X-Krikbuzz-Time', String(Date.now()));
        return json(res, 200, { status: 'ok' });
      }
      if (method === 'GET' && path === '/api/matches') return json(res, 200, { matches: store.matches() });
      if (method === 'POST' && (path === '/api/auth/signup' || path === '/api/auth/login')) {
        store.takeRateLimit('auth', ip, 25, 60_000);
        const input = await body(req);
        return path.endsWith('/signup') ? json(res, 201, await auth.signup(input)) : json(res, 200, await auth.login(input));
      }
      if (method === 'POST' && path === '/api/auth/logout') {
        auth.logout(req);
        return json(res, 200, { status: 'ok' });
      }
      const route = /^\/api\/matches\/([^/]+)\/([^/]+)$/.exec(path);
      if (!route || route[1] !== MATCH.id) throw new HttpError(404, 'Match or endpoint not found.');
      const endpoint = route[2];
      if (method === 'GET') {
        if (endpoint === 'balls') return await streamReplay(res, cursor(url.searchParams.get('since')));
        if (endpoint === 'leaderboard') return json(res, 200, { leaderboard: store.leaderboard() });
        if (endpoint === 'chat') return json(res, 200, { messages: store.chat() });
        if (endpoint === 'push') return json(res, 200, { publicKey: push.publicKey });
        if (endpoint === 'predictions') return json(res, 200, { predictions: store.predictions(auth.require(req)) });
        if (endpoint === 'state') {
          return json(res, 200, store.readSnapshot(() => ({
            match: store.matches()[0], balls: store.recent(36), chat: store.chat(),
            leaderboard: store.leaderboard(), summary: store.latestSummary(), aiEnabled: ai.enabled,
            ai: ai.configuration, voiceEnabled: voice.enabled, voiceModel: voice.enabled ? voice.model : null,
          })));
        }
      }
      if (endpoint === 'push' && (method === 'POST' || method === 'DELETE')) {
        store.takeRateLimit('push', ip, 20, 60_000);
        const subscription = parseSubscription(await body(req));
        if (method === 'POST') store.savePushSubscription(subscription);
        else store.removePushSubscription(subscription.endpoint, subscription.keys.auth);
        return json(res, 200, { subscribed: method === 'POST' });
      }
      if (method === 'POST') {
        if (endpoint === 'simulate') {
          const admin = auth.require(req, 'admin');
          store.takeRateLimit('admin', admin.id, 20, 10_000);
          req.resume();
          return json(res, 200, { ball: simulate() });
        }
        if (endpoint === 'predictions') {
          const user = auth.require(req);
          const input = await body(req);
          if (!Number.isSafeInteger(input.innings) || input.innings < 1
            || !Number.isInteger(input.over) || input.over < 1 || input.over > MAX_OVERS
            || !BUCKETS.includes(input.bucket)) throw new HttpError(400, 'Invalid innings, over, or run bucket.');
          return json(res, 201, { prediction: store.addPrediction(user, input) });
        }
        if (endpoint === 'chat') {
          const user = auth.require(req);
          store.takeRateLimit('chat', user.id, 5, 10_000);
          const text = requiredText((await body(req)).text, 300, 'Message');
          if (/\p{Cc}/u.test(text)) throw new HttpError(400, 'Messages must fit on one line.');
          if (!await ai.moderate(text)) throw new HttpError(422, 'This message was blocked by moderation.');
          const message = store.addChat(user, text);
          publish({ type: 'chat', message });
          return json(res, 201, { message });
        }
        if (endpoint === 'ask') {
          store.takeRateLimit('ask', ip, 20, 60_000);
          const question = requiredText((await body(req)).question, 240, 'Question');
          return json(res, 200, await ai.answer(question, store));
        }
        if (endpoint === 'transcribe') {
          if (req.headers['content-type'] !== 'application/octet-stream') {
            throw new HttpError(415, 'Send 16 kHz mono PCM audio.');
          }
          store.takeRateLimit('voice', ip, 6, 60_000);
          return json(res, 200, await voice.transcribe(await readBytes(req, MAX_VOICE_BYTES)));
        }
      }
      throw new HttpError(404, 'Endpoint not found.');
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (!(error instanceof HttpError)) console.error(error);
      return json(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong.' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== MATCH.id) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const since = cursor(url.searchParams.get('since'));
      const current = store.current().seq;
      if (since > current || hub.clients.size >= 1000) {
        socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
        return;
      }
      hub.handleUpgrade(req, socket, head, ws => {
        ws.alive = true;
        ws.on('pong', () => { ws.alive = true; });
        ws.on('error', () => ws.terminate());
        ws.on('close', () => live.delete(ws));
        let after = since;
        function catchUp() {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (ws.bufferedAmount > 128_000) {
            setTimeout(catchUp, 20).unref();
            return;
          }
          const through = store.current().seq;
          for (const ball of store.balls(after, through, 128)) {
            ws.send(JSON.stringify(ball));
            after = ball.seq;
          }
          // A remote writer can commit here, but its notification runs after this callback.
          if (after < through) setImmediate(catchUp);
          else {
            ws.lastSeq = after;
            live.add(ws);
            ws.send(JSON.stringify({ type: 'ready', lastSeq: after }));
          }
        }
        catchUp();
      });
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of hub.clients) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 20_000).unref();
  // Repair a live subscriber's tail if Redis dropped a notification during a disconnect.
  const reconciliation = broker && setInterval(reconcileBalls, 2000).unref();
  let simulator;
  if (primary && interval > 0) {
    simulator = setInterval(() => {
      try { simulate(); } catch (error) { console.error('Simulator:', error); }
    }, interval).unref();
  }
  setImmediate(processCommentary);

  return {
    server, store, simulate,
    async close() {
      closing = true;
      clearInterval(simulator);
      clearInterval(heartbeat);
      clearInterval(reconciliation);
      for (const client of hub.clients) client.terminate();
      hub.close();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await commentaryWork;
      await Promise.all(pendingAlerts);
      broker?.close();
      store.db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await createApp();
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 3000);
  app.server.listen(port, host, () => console.log('Krikbuzz Live listening on ' + host + ':' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close());
}
