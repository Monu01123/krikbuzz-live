import { createHash, randomBytes, scrypt as deriveKey, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './store.js';

const scrypt = promisify(deriveKey);
const SESSION_AGE = 7 * 24 * 60 * 60 * 1000;
const PARAMETERS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const digest = token => createHash('sha256').update(token).digest('hex');
const normalizeEmail = email => typeof email === 'string' ? email.trim().toLowerCase() : '';

async function passwordHash(password, salt) {
  return scrypt(password, salt, 64, PARAMETERS);
}

export async function createAuth(db, env) {
  const readUser = db.prepare('SELECT * FROM users WHERE email = ?');
  const insertUser = db.prepare('INSERT INTO users(email, name, password_hash, role) VALUES (?, ?, ?, ?)');
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const lookupSession = db.prepare(`
    SELECT users.id, users.name, users.email, users.role FROM sessions
    JOIN users ON users.id = sessions.user_id WHERE digest = ? AND expires_at > ?
  `);
  const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const dummyHash = await passwordHash('unused', randomBytes(16).toString('hex'));
  let activeHashes = 0;

  async function boundedHash(password, salt) {
    if (activeHashes >= 4) throw new HttpError(429, 'Too many sign-in requests. Try again.');
    activeHashes += 1;
    try {
      return await passwordHash(password, salt);
    } finally {
      activeHashes -= 1;
    }
  }

  function validate(email, password) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
      || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new HttpError(400, 'Enter a valid email and a password of 8–128 characters.');
    }
  }

  async function createUser(email, password, name, role) {
    validate(email, password);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 48 || /[\p{C}]/u.test(name)) {
      throw new HttpError(400, 'Enter a name of 1–48 characters.');
    }
    const salt = randomBytes(16).toString('hex');
    const hash = await boundedHash(password, salt);
    try {
      const { lastInsertRowid: id } = insertUser.run(email, name.trim(), salt + ':' + hash.toString('hex'), role);
      return { id, email, name: name.trim(), role };
    } catch (error) {
      if (readUser.get(email)) throw new HttpError(409, 'This email is already registered.');
      throw error;
    }
  }

  if (env.ADMIN_EMAIL || env.ADMIN_PASSWORD) {
    if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD.');
    const email = normalizeEmail(env.ADMIN_EMAIL);
    const existing = readUser.get(email);
    if (!existing) await createUser(email, env.ADMIN_PASSWORD, 'Demo Admin', 'admin');
    else if (existing.role !== 'admin') throw new Error('ADMIN_EMAIL belongs to an existing fan.');
  }

  function newSession(user) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    deleteExpired.run(now);
    insertSession.run(digest(token), user.id, now + SESSION_AGE);
    return { token, user };
  }

  return {
    async signup({ email, password, name }) {
      return newSession(await createUser(normalizeEmail(email), password, name, 'fan'));
    },
    async login({ email, password }) {
      email = normalizeEmail(email);
      validate(email, password);
      const row = readUser.get(email);
      const [salt, expected] = row ? row.password_hash.split(':') : ['missing-account', dummyHash.toString('hex')];
      const candidate = await boundedHash(password, salt);
      if (!timingSafeEqual(candidate, Buffer.from(expected, 'hex')) || !row) {
        throw new HttpError(401, 'Email or password is incorrect.');
      }
      const { password_hash, ...user } = row;
      return newSession(user);
    },
    require(request, role) {
      const token = /^Bearer ([\w-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const user = token && lookupSession.get(digest(token), Date.now());
      if (!user) throw new HttpError(401, 'Sign in to continue.');
      if (role && user.role !== role) throw new HttpError(403, 'Admin access required.');
      return user;
    },
    logout(request) {
      this.require(request);
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest(request.headers.authorization.slice(7)));
    },
  };
}

export function rateLimiter(maximum, interval) {
  const buckets = new Map();
  const reap = setInterval(() => {
    const cutoff = Date.now() - interval;
    for (const [key, times] of buckets) if (times.at(-1) <= cutoff) buckets.delete(key);
  }, interval).unref();

  return {
    take(key) {
      const now = Date.now();
      const times = (buckets.get(key) ?? []).filter(time => time > now - interval);
      if (times.length >= maximum) throw new HttpError(429, 'Too many requests. Wait a moment and try again.');
      times.push(now);
      buckets.set(key, times);
    },
    close: () => clearInterval(reap),
  };
}
