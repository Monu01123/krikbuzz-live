import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DESCRIPTIONS, MATCH, bucketFor, deliver, newInnings, predictionWindows, scoreOf, commentaryOptions } from './cricket.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    db.exec(`
    CREATE TABLE IF NOT EXISTS match_state (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS balls (
      seq INTEGER PRIMARY KEY, innings INTEGER NOT NULL, over_number INTEGER NOT NULL,
      batter TEXT NOT NULL, bat_runs INTEGER NOT NULL, runs INTEGER NOT NULL, wicket INTEGER NOT NULL,
      payload TEXT NOT NULL, commentary TEXT NOT NULL, ai_state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS balls_innings ON balls(innings, seq);
    CREATE INDEX IF NOT EXISTS balls_ai_pending ON balls(seq) WHERE ai_state = 'pending';
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS predictions (
      user_id INTEGER NOT NULL REFERENCES users(id), innings INTEGER NOT NULL, over_number INTEGER NOT NULL,
      bucket TEXT NOT NULL, points INTEGER, result TEXT,
      PRIMARY KEY(user_id, innings, over_number)
    );
    CREATE INDEX IF NOT EXISTS predictions_over ON predictions(innings, over_number);
    CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS innings_summaries (
      innings INTEGER PRIMARY KEY, highlights TEXT NOT NULL, source TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS request_attempts (
      bucket TEXT NOT NULL, subject TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attempts_by_subject ON request_attempts(bucket, subject, created_at);
    CREATE INDEX IF NOT EXISTS attempts_by_time ON request_attempts(created_at);
    CREATE TABLE IF NOT EXISTS push_identity (
      id INTEGER PRIMARY KEY CHECK(id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL
    );
    `);
    db.prepare('INSERT OR IGNORE INTO match_state VALUES (?, 0, ?)').run(MATCH.id, JSON.stringify(newInnings()));
  } catch (error) {
    db.close();
    throw error;
  }

  function transaction(work, begin = 'BEGIN IMMEDIATE') {
    db.exec(begin);
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const readState = db.prepare('SELECT seq, state FROM match_state WHERE id = ?');
  const insertBall = db.prepare('INSERT INTO balls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const updateState = db.prepare('UPDATE match_state SET seq = ?, state = ? WHERE id = ?');
  const settleOver = db.prepare(`
    UPDATE predictions SET result = ?, points = CASE
      WHEN bucket = ? THEN 10
      WHEN (? = '6-10' OR bucket = '6-10') THEN 3
      ELSE 0 END
    WHERE innings = ? AND over_number = ? AND points IS NULL
  `);
  const voidInnings = db.prepare(`
    UPDATE predictions SET points = 0, result = 'void'
    WHERE innings = ? AND points IS NULL
  `);
  const replay = db.prepare('SELECT payload, commentary, ai_state FROM balls WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?');
  const recent = db.prepare('SELECT payload, commentary, ai_state FROM balls ORDER BY seq DESC LIMIT ?');
  const pending = db.prepare("SELECT payload, commentary, ai_state FROM balls WHERE ai_state = 'pending' ORDER BY seq LIMIT 1");
  const countAttempts = db.prepare('SELECT COUNT(*) AS used FROM request_attempts WHERE bucket = ? AND subject = ? AND created_at > ?');
  const addAttempt = db.prepare('INSERT INTO request_attempts VALUES (?, ?, ?)');
  const purgeAttempts = db.prepare('DELETE FROM request_attempts WHERE created_at <= ?');
  const getPushIdentity = db.prepare('SELECT public_key AS publicKey, private_key AS privateKey FROM push_identity WHERE id = 1');
  const savePushIdentity = db.prepare('INSERT OR IGNORE INTO push_identity VALUES (1, ?, ?)');
  const savePushSubscription = db.prepare('INSERT OR REPLACE INTO push_subscriptions VALUES (?, ?, ?)');
  const deletePushSubscription = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND auth = ?');
  const listPushSubscriptions = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions');

  function current() {
    const row = readState.get(MATCH.id);
    return { seq: row.seq, state: JSON.parse(row.state) };
  }

  function withCommentary(row) {
    if (!row) return null;
    const ball = JSON.parse(row.payload);
    if (row.ai_state === 'ai' && !commentaryOptions(ball).includes(row.commentary)) {
      return { ...ball, commentary: DESCRIPTIONS[ball.kind], commentarySource: 'scorecard' };
    }
    return { ...ball, commentary: row.commentary, commentarySource: row.ai_state };
  }

  function addBall(outcome, useAi) {
    return transaction(() => {
      const { seq, state } = current();
      const delivery = deliver(state, outcome, seq + 1);
      const { ball } = delivery;
      const commentary = DESCRIPTIONS[ball.kind];
      const source = useAi ? 'pending' : 'scorecard';
      insertBall.run(ball.seq, ball.innings, ball.over, ball.batter, ball.batRuns, ball.runs,
        +ball.wicket, JSON.stringify(ball), commentary, source);
      updateState.run(ball.seq, JSON.stringify(delivery.state), MATCH.id);
      if (ball.overComplete) {
        const bucket = bucketFor(ball.overRuns);
        settleOver.run(bucket, bucket, bucket, ball.innings, ball.over);
      }
      if (delivery.state.ended) {
        voidInnings.run(ball.innings);
        saveInningsSummary(ball, useAi);
      }
      return { ...ball, commentary, commentarySource: source };
    });
  }

  function addPrediction(user, input) {
    return transaction(() => {
      const { innings, over, bucket } = input;
      const { state } = current();
      const duplicate = db.prepare('SELECT 1 FROM predictions WHERE user_id = ? AND innings = ? AND over_number = ?')
        .get(user.id, innings, over);
      if (duplicate) throw new HttpError(409, 'You already predicted this over.');
      if (!predictionWindows(state).some(window => window.innings === innings && window.over === over)) {
        throw new HttpError(409, 'This over is locked or its prediction window is still closed.');
      }
      db.prepare('INSERT INTO predictions(user_id, innings, over_number, bucket) VALUES (?, ?, ?, ?)')
        .run(user.id, innings, over, bucket);
      return { innings, over, bucket };
    });
  }

  const leaderboard = db.prepare(`
    SELECT users.id, users.name, SUM(predictions.points) AS points,
      SUM(predictions.points = 10) AS correct, COUNT(*) AS scored
    FROM predictions JOIN users ON users.id = predictions.user_id
    WHERE predictions.result IS NOT NULL AND predictions.result <> 'void'
    GROUP BY users.id ORDER BY points DESC, correct DESC, users.id ASC LIMIT 50
  `);

  const topScorers = db.prepare(`
    SELECT batter, SUM(bat_runs) AS runs FROM balls WHERE innings BETWEEN ? AND ?
    GROUP BY batter HAVING SUM(bat_runs) > 0 ORDER BY runs DESC, batter ASC
  `);
  const inningsStats = db.prepare(`
    SELECT SUM(bat_runs = 4) AS fours, SUM(bat_runs = 6) AS sixes,
      SUM(runs - bat_runs) AS extras, MAX(runs) AS biggestBall
    FROM balls WHERE innings = ?
  `);
  const lookupChat = db.prepare(`
    SELECT chat.id, users.name, chat.text, chat.created_at AS createdAt
    FROM chat JOIN users ON users.id = chat.user_id ORDER BY chat.id DESC LIMIT 50
  `);

  function saveInningsSummary(ball, useAi) {
    const { batting, runs, wickets, overs } = ball.score;
    const scorers = topScorers.all(ball.innings, ball.innings);
    const best = scorers[0];
    const leaders = scorers.filter(row => row.runs === best?.runs).map(row => row.batter);
    const { fours, sixes } = inningsStats.get(ball.innings);
    const highlights = [
      batting + ' finished on ' + runs + '/' + wickets + ' after ' + overs + ' overs.',
      best ? leaders.join(' and ') + (leaders.length > 1 ? ' shared' : ' led') + ' the innings with '
        + best.runs + ' runs.' : 'The batters scored no runs off the bat.',
      batting + ' hit ' + fours + (fours === 1 ? ' four' : ' fours') + ' and '
        + sixes + (sixes === 1 ? ' six.' : ' sixes.'),
    ];
    db.prepare('INSERT INTO innings_summaries VALUES (?, ?, ?)').run(
      ball.innings, JSON.stringify(highlights), useAi ? 'pending' : 'scorecard');
  }

  function parseSummary(row) {
    return row ? { ...row, highlights: JSON.parse(row.highlights) } : null;
  }

  return {
    db, current, addBall, addPrediction,
    readSnapshot: work => transaction(work, 'BEGIN'),
    pushIdentity(generate) {
      const existing = getPushIdentity.get();
      if (existing) return existing;
      const { publicKey, privateKey } = generate();
      savePushIdentity.run(publicKey, privateKey);
      return getPushIdentity.get();
    },
    savePushSubscription({ endpoint, keys }) {
      savePushSubscription.run(endpoint, keys.p256dh, keys.auth);
    },
    removePushSubscription: (endpoint, auth) => deletePushSubscription.run(endpoint, auth),
    listPushSubscriptions: () => listPushSubscriptions.all(),
    takeRateLimit(bucket, key, maximum, interval) {
      transaction(() => {
        const now = Date.now();
        purgeAttempts.run(now - 60_000);
        const { used } = countAttempts.get(bucket, String(key), now - interval);
        if (used >= maximum) throw new HttpError(429, 'Too many requests. Wait a moment and try again.');
        addAttempt.run(bucket, String(key), now);
      });
    },
    matches() {
      const { seq, state } = current();
      return [{ ...MATCH, seq, innings: state.innings, score: scoreOf(state), window: predictionWindows(state)[0] ?? null }];
    },
    recent: limit => recent.all(limit).reverse().map(withCommentary),
    balls: (since, through, limit = 1000) => replay.all(since, through, limit).map(withCommentary),
    pending: () => withCommentary(pending.get()),
    latestSummary() {
      return parseSummary(db.prepare('SELECT * FROM innings_summaries ORDER BY innings DESC LIMIT 1').get());
    },
    pendingSummary() {
      return parseSummary(db.prepare("SELECT * FROM innings_summaries WHERE source = 'pending' ORDER BY innings LIMIT 1").get());
    },
    updateSummary(summary) {
      db.prepare("UPDATE innings_summaries SET highlights = ?, source = ? WHERE innings = ? AND source = 'pending'")
        .run(JSON.stringify(summary.highlights), summary.source, summary.innings);
    },
    updateCommentary(seq, commentary, source) {
      db.prepare("UPDATE balls SET commentary = ?, ai_state = ? WHERE seq = ? AND ai_state = 'pending'")
        .run(commentary, source, seq);
    },
    leaderboard: () => leaderboard.all(),
    predictions(user) {
      return db.prepare(`
        SELECT innings, over_number AS over, bucket, points, result
        FROM predictions WHERE user_id = ? ORDER BY innings DESC, over_number DESC LIMIT 30
      `).all(user.id);
    },
    topScorers: (first, last) => topScorers.all(first, last),
    inningsStats: innings => inningsStats.get(innings),
    chat: () => lookupChat.all().reverse(),
    addChat(user, text) {
      const createdAt = Date.now();
      const { lastInsertRowid: id } = db.prepare('INSERT INTO chat(user_id, text, created_at) VALUES (?, ?, ?)')
        .run(user.id, text, createdAt);
      return { id, name: user.name, text, createdAt };
    },
  };
}
