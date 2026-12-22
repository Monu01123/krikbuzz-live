import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from 'puppeteer-core';
import webPush from 'web-push';
import { createApp } from '../src/server.js';

const edgePath = join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
  'Microsoft', 'Edge', 'Application', 'msedge.exe');
const executablePath = process.env.PUSH_BROWSER_PATH || (existsSync(edgePath) ? edgePath : null);
const profileRoot = await realpath(tmpdir());
const profile = await realpath(await mkdtemp(join(profileRoot, 'krikbuzz-push-')));
assert.equal(dirname(profile), profileRoot);
assert.ok(basename(profile).startsWith('krikbuzz-push-'));

const deliveries = [
  { batRuns: 0, extraRuns: 0, wicket: false, kind: 'dot' },
  { batRuns: 0, extraRuns: 0, wicket: true, kind: 'wicket' },
].values();
let accepted;
const app = await createApp({
  dbPath: ':memory:', env: {}, interval: 0, outcome: () => deliveries.next().value,
  async sendPush(...args) {
    const response = await webPush.sendNotification(...args);
    accepted = response.statusCode;
    return response;
  },
});

let browser;
try {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  browser = await launch({
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    userDataDir: profile,
    headless: true,
    ignoreDefaultArgs: [
      '--disable-background-networking', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    ],
  });

  const context = browser.defaultBrowserContext();
  await context.overridePermissions(origin, ['notifications']);
  const match = (await context.pages())[0];
  await match.goto(origin);
  await match.waitForSelector('#wicket-alert-button', { visible: true, timeout: 12_000 });
  await match.click('#wicket-alert-button');
  await match.waitForSelector('#wicket-alert-status:not(:empty)', { timeout: 45_000 });
  const result = await match.$eval('#wicket-alert-status', node => node.textContent);
  assert.match(result, /alerts are on/, result);

  const other = await context.newPage();
  await other.goto(origin + '/api/health');
  await other.bringToFront();
  await match.waitForFunction(() => document.visibilityState === 'hidden', { timeout: 7000 });
  assert.equal(await other.evaluate(() => document.visibilityState), 'visible');

  const notifications = async () => other.evaluate(async () => {
    const notes = await (await navigator.serviceWorker.ready).getNotifications();
    return notes.map(({ tag, title, body }) => ({ tag, title, body }));
  });

  assert.equal(app.simulate().kind, 'dot');
  await sleep(750);
  assert.equal(accepted, undefined, 'A dot ball must not hit the push relay.');
  assert.deepEqual(await notifications(), []);
  const wicket = app.simulate();
  assert.equal(wicket.kind, 'wicket');
  const expected = {
    tag: 'wicket-' + wicket.seq, title: 'Wicket! ' + wicket.batter + ' is out',
    body: 'Mumbai 0/1 after 0.2 overs.',
  };
  const deadline = Date.now() + 20_000;
  let received;
  while (Date.now() < deadline) {
    received = (await notifications()).find(note => note.tag === expected.tag);
    if (received) break;
    await sleep(200);
  }
  assert.deepEqual(received, expected, 'Live push was not displayed. Relay status: ' + accepted);
  assert.equal(accepted, 201);

  assert.equal(await match.evaluate(() => document.visibilityState), 'hidden');
  console.log('PASS a real Web Push notification appeared while the match tab was hidden.');
  console.log(received.title + ' | ' + received.body);

  await match.bringToFront();
  await match.click('#wicket-alert-button');
  await match.waitForFunction(() => document.querySelector('#wicket-alert-status').textContent === 'Wicket alerts are off.');
  assert.deepEqual(app.store.listPushSubscriptions(), []);
  console.log('PASS disabling alerts removed the local subscription.');
} finally {
  try {
    await browser?.close();
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
