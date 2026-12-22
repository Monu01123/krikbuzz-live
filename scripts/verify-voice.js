import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launch } from 'puppeteer-core';
import { createApp } from '../src/server.js';

const workParent = await realpath(tmpdir());
const work = await realpath(await mkdtemp(join(workParent, 'krikbuzz-voice-')));
assert.equal(dirname(work), workParent);
assert.ok(basename(work).startsWith('krikbuzz-voice-'));

const misheardRate = process.argv.includes('--misheard-rate');
const rateQuestion = misheardRate || process.argv.includes('--run-rate');
const spokenQuestion = misheardRate ? 'What is done rate?' : rateQuestion ? 'What is the run rate?' : 'Who is the top scorer?';

async function speechFixture() {
  if (process.env.VOICE_TEST_WAV) return resolve(process.env.VOICE_TEST_WAV);
  if (process.platform !== 'win32') throw new Error('Set VOICE_TEST_WAV to a WAV of “' + spokenQuestion + '”.');
  const file = join(work, 'question.wav');
  const script = [
    'Add-Type -AssemblyName System.Speech',
    '$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()',
    '$format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000, "Sixteen", "Mono")',
    '$prompt = [System.Speech.Synthesis.PromptBuilder]::new()',
    '$prompt.AppendBreak([TimeSpan]::FromMilliseconds(450))',
    '$prompt.AppendText($env:KRIKBUZZ_TEST_QUESTION)',
    '$prompt.AppendBreak([TimeSpan]::FromMilliseconds(500))',
    '$voice.SetOutputToWaveFile($env:KRIKBUZZ_TEST_WAV, $format)',
    '$voice.Speak($prompt)',
    '$voice.Dispose()',
  ].join('\n');
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, KRIKBUZZ_TEST_WAV: file, KRIKBUZZ_TEST_QUESTION: spokenQuestion },
    windowsHide: true, timeout: 15_000,
  });
  return file;
}

const edgePath = join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
  'Microsoft', 'Edge', 'Application', 'msedge.exe');
const executablePath = process.env.VOICE_BROWSER_PATH || (existsSync(edgePath) ? edgePath : null);
let app;
let browser;
try {
  const wav = await speechFixture();
  assert.ok(existsSync(wav), 'The WAV fixture was not created.');
  const env = { ...process.env, REDIS_URL: '', ADMIN_EMAIL: '', ADMIN_PASSWORD: '' };
  app = await createApp({ env, dbPath: ':memory:', interval: 0 });
  const ball = app.store.addBall({ batRuns: 4, extraRuns: 0, wicket: false, kind: 'four' }, false);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const snapshot = await (await fetch(origin + '/api/matches/demo/state')).json();
  assert.equal(snapshot.voiceEnabled, true, 'Install the Whisper model first with npm run setup:voice.');
  const silence = await fetch(origin + '/api/matches/demo/transcribe', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(16000),
  });
  assert.equal(silence.status, 422, 'Silent audio should be rejected before inference.');

  browser = await launch({
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    userDataDir: join(work, 'profile'),
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav + '%noloop'],
  });
  const context = browser.defaultBrowserContext();
  await context.overridePermissions(origin, ['microphone']);
  const page = (await context.pages())[0];
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.goto(origin);
  await page.click('.match-actions a[href="#ask-voice"]');
  await page.waitForFunction(() => location.hash === '#ask-voice');
  await page.waitForSelector('#ask-voice', { visible: true });
  await page.click('#ask-voice');
  await page.waitForFunction(() => document.querySelector('#ask-voice').textContent === 'Stop recording');
  await sleep(3200);

  const transcriptResponse = page.waitForResponse(response => response.url().endsWith('/transcribe'));
  const answerResponse = page.waitForResponse(response => response.url().endsWith('/ask'));
  await page.click('#ask-voice');
  const recognition = await transcriptResponse;
  const transcript = await recognition.json();
  assert.equal(recognition.status(), 200, JSON.stringify(transcript));
  assert.match(transcript.question, rateQuestion ? /run rate/i : /top scor/i);
  if (misheardRate) {
    assert.match(transcript.transcript, /\bdone rate\b/i);
    assert.equal(transcript.question, 'What is the run rate?');
    assert.match(await page.$eval('#voice-status', node => node.textContent), /Heard .*done rate.*Asking .*run rate/i);
  }
  const response = await answerResponse;
  const answer = await response.json();
  assert.equal(response.status(), 200);
  assert.equal(answer.source, 'scorecard');
  assert.equal(answer.seq, ball.seq);
  assert.equal(answer.answer, rateQuestion ? 'Mumbai is scoring at 24.00 runs per over.' : ball.batter + ' leads with 4 runs.');
  await page.waitForFunction(expected => document.getElementById('answer').textContent === expected, {}, answer.answer);
  assert.equal(await page.$eval('#question', input => input.value), transcript.question);
  console.log('PASS microphone recording → local ' + snapshot.voiceModel + ': ' + transcript.transcript);
  console.log('PASS Ask the Match (' + answer.classifiedBy + ', seq ' + answer.seq + '): ' + answer.answer);

  await page.$eval('#question', input => { input.value = 'What was the last word?'; });
  await page.click('#ask-form button[type="submit"]');
  await page.waitForSelector('#ask-clarification', { visible: true });
  assert.equal(await page.$eval('#ask-clarification', button => button.textContent), 'What was the last ball?');
  await page.click('#ask-clarification');
  await page.waitForFunction(() => document.getElementById('answer').textContent.includes('Four runs off the bat.'));
  console.log('PASS the unclear phrase offers the last-ball question and the correction returns the recorded delivery.');

  await page.$eval('#question', input => { input.value = 'What is done rate?'; });
  await page.click('#ask-form button[type="submit"]');
  await page.waitForFunction(() => {
    const answer = document.getElementById('answer').textContent;
    return answer.includes('Interpreted as “What is the run rate?”') && answer.includes('24.00 runs per over.');
  });
  console.log('PASS “What is done rate?” is interpreted as the current run rate and shows the correction.');

  const limitedBrowser = await context.newPage();
  await limitedBrowser.evaluateOnNewDocument(() => {
    Object.defineProperty(Navigator.prototype, 'mediaDevices', { get: () => undefined });
  });
  await limitedBrowser.goto(origin);
  await limitedBrowser.waitForSelector('#ask-voice', { visible: true });
  await limitedBrowser.waitForFunction(() => document.getElementById('voice-status').textContent.includes('Chrome or Edge'));
  console.log('PASS the voice control stays visible and offers guidance when microphone access is unavailable.');
} finally {
  try {
    await browser?.close();
  } finally {
    if (app?.server.listening) await app.close();
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
