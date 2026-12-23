import { bindVoiceAsk } from './voice.js';

const $ = id => document.getElementById(id);
const base = '/api/matches/demo';
const SNAPSHOT_KEY = 'krikbuzz-scorecard';
const ACCOUNT_KEY = 'krikbuzz-account';
const tokenLabel = { wicket: 'W', dot: '0', wide: 'Wd', 'no-ball': 'Nb' };
const eventLabel = { wicket: 'Wicket', wide: 'Wide', 'no-ball': 'No-ball', four: 'Four', six: 'Six' };
let account = readLocal(ACCOUNT_KEY);
let state = null;
let balls = [];
let chat = [];
let board = [];
let summary = null;
let picks = new Map();
let socket = null;
let timer = null;
let reconnectDelay = 300;
let lastContact = Date.now();
let connected = false;
let connecting = false;
let submittingPick = false;
let stageKey = '';
let authMode = 'login';

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function saveLocal(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Browsing without storage still supports scoring and the current session.
  }
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function message(id, text, error = false) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle('error', error);
}

async function api(path, { method = 'GET', data, audio, auth = false, timeout = 9000 } = {}) {
  const headers = {};
  if (data) headers['Content-Type'] = 'application/json';
  if (audio) headers['Content-Type'] = 'application/octet-stream';
  if (auth && account?.token) headers.Authorization = 'Bearer ' + account.token;
  const response = await fetch(path, {
    method, headers, body: audio ?? (data ? JSON.stringify(data) : undefined),
    signal: AbortSignal.timeout(timeout),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || 'The request failed. Try again.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function labelBall(ball) {
  const token = element('span', tokenLabel[ball.kind] ?? ball.runs, 'ball-token');
  token.dataset.kind = ball.kind;
  token.setAttribute('aria-label', eventLabel[ball.kind] ?? ball.runs + ' runs');
  return token;
}

function renderScore() {
  if (!state) return;
  const { score } = state;
  $('score').textContent = score.runs + '/' + score.wickets;
  $('overs').textContent = score.overs + ' / 5 overs';
  $('rate').textContent = score.legalBalls ? score.runRate.toFixed(2) : '—';
  $('innings').textContent = 'Match ' + score.edition + ' · Innings ' + score.inningsNumber;
  for (const team of ['mum', 'che']) {
    const batting = score.batting.toLowerCase() === team;
    $('team-' + team).dataset.batting = String(batting);
    $(team + '-detail').textContent = batting ? (score.ended ? 'Innings complete' : 'Batting')
      : score.target ? score.target - 1 + ' runs' : 'Bowling';
  }
  const last = balls.at(-1);
  $('match-stat-label').textContent = score.target ? 'CHASE' : 'LAST DELIVERY';
  $('match-stat').textContent = score.target
    ? Math.max(0, score.target - score.runs) + ' needed'
    : last ? eventLabel[last.kind] ?? last.runs + (last.runs === 1 ? ' run' : ' runs') : '—';
  const overBalls = balls.filter(ball => ball.innings === state.innings && ball.over === last?.over);
  $('over-label').textContent = last?.overComplete ? 'LAST OVER' : 'THIS OVER';
  $('this-over').setAttribute('aria-label', last?.overComplete ? 'Deliveries in the last over' : 'Deliveries this over');
  $('this-over').replaceChildren(...(overBalls.length ? overBalls.map(labelBall) : ['—']));
}

function renderCommentary(node, ball) {
  node.textContent = ball.commentary;
  if (ball.commentarySource === 'ai') {
    const credit = element('span', 'AI', 'commentary-credit');
    credit.setAttribute('aria-label', 'Selected by AI from verified ball data');
    node.append(' ', credit);
  }
}

function deliveryRow(ball) {
  const row = element('li');
  row.dataset.seq = ball.seq;
  const marker = element('time', ball.label);
  marker.dateTime = new Date(ball.createdAt).toISOString();
  const copy = element('div');
  const commentary = element('p');
  renderCommentary(commentary, ball);
  copy.append(element('strong', ball.bowler + ' to ' + ball.batter), commentary);
  row.append(marker, labelBall(ball), copy);
  return row;
}

function renderFeed() {
  const feed = $('feed');
  if (!balls.length) return feed.replaceChildren(element('li', 'Waiting for the first delivery.', 'empty'));
  const scroll = feed.scrollTop;
  feed.replaceChildren(...balls.slice().reverse().map(deliveryRow));
  feed.scrollTop = scroll;
}

function renderChat() {
  const list = $('chat');
  const shouldScroll = list.scrollHeight - list.clientHeight - list.scrollTop < 40;
  if (!chat.length) return list.replaceChildren(element('li', 'No messages yet. Start the conversation.', 'empty'));
  list.replaceChildren(...chat.map(item => {
    const row = element('li');
    row.append(element('strong', item.name), element('p', item.text));
    return row;
  }));
  if (shouldScroll) list.scrollTop = list.scrollHeight;
}

function renderBoard() {
  const list = $('leaderboard');
  if (!board.length) return list.replaceChildren(element('li', 'Scores appear after the first predicted over.', 'empty'));
  list.replaceChildren(...board.map((entry, index) => {
    const row = element('li');
    row.append(element('span', index + 1), element('span', entry.name), element('strong', entry.points + ' pts'));
    return row;
  }));
}

function pickKey(window) {
  return window ? window.innings + '/' + window.over : '';
}

function renderPrediction() {
  const window = state?.window;
  const key = pickKey(window);
  const pick = picks.get(key);
  if (key !== stageKey) {
    stageKey = key;
    $('predict-form').reset();
    message('predict-status', '');
  }
  if (pick) {
    for (const input of $('predict-form').elements) {
      if (input.type === 'radio') input.checked = input.value === pick.bucket;
    }
  }
  $('predict-stage').textContent = window ? 'Over ' + window.over + (window.innings !== state.innings ? ' · Next innings' : '')
    : 'Waiting for the next innings';
  $('window-tag').dataset.open = String(Boolean(connected && window && !pick));
  $('window-tag').textContent = !connected ? 'WAITING' : pick ? 'SAVED' : window ? 'OPEN' : 'LOCKED';
  $('prediction-options').disabled = !connected || !window || Boolean(pick) || submittingPick;
  $('predict-form').noValidate = !account;
  $('predict-submit').textContent = pick ? 'Prediction saved' : account ? 'Lock prediction' : 'Sign in to predict';
}

function renderAccount() {
  $('auth-button').textContent = account?.user?.name || 'Sign in';
  $('chat-input').placeholder = account ? 'Share your reaction…' : 'Sign in to send a message';
  renderPrediction();
}

function connection(status) {
  connected = status === 'live';
  const names = { live: 'Live now', connecting: 'Reconnecting', offline: 'Offline' };
  $('connection').dataset.state = status;
  $('connection').querySelector('span').textContent = names[status];
  for (const id of ['score-status', 'feed-status']) {
    $(id).dataset.live = String(connected);
    $(id).textContent = connected ? 'LIVE' : status === 'offline' ? 'OFFLINE' : 'SYNCING';
  }
  renderPrediction();
}

function cacheScore() {
  if (state) saveLocal(SNAPSHOT_KEY, { match: state, balls, summary, savedAt: Date.now() });
}

function renderSummary(update) {
  if (!update || update.innings < (summary?.innings ?? 0)
    || (update.innings === summary?.innings && summary.source === 'ai' && update.source !== 'ai')) return;
  summary = update;
  $('innings-summary').hidden = false;
  $('highlights').replaceChildren(...summary.highlights.map(line => element('li', line)));
}

function renderSnapshot(snapshot) {
  state = snapshot.match;
  balls = snapshot.balls;
  chat = snapshot.chat ?? [];
  board = snapshot.leaderboard ?? [];
  renderScore();
  renderFeed();
  renderChat();
  renderBoard();
  renderSummary(snapshot.summary);
  showVoiceAsk(snapshot.voiceEnabled);
  renderPrediction();
}

function addChat(item) {
  if (chat.some(message => message.id === item.id)) return;
  chat = [...chat, item].sort((a, b) => a.id - b.id).slice(-50);
  renderChat();
}

function patchCommentary(update) {
  const ball = balls.find(item => item.seq === update.ballSeq);
  if (!ball) return;
  ball.commentary = update.commentary;
  ball.commentarySource = update.commentarySource;
  const row = $('feed').querySelector('[data-seq="' + ball.seq + '"] p');
  if (row) renderCommentary(row, ball);
  cacheScore();
}

async function refreshAfterReplay(ws) {
  const since = state.seq;
  try {
    const snapshot = await api(base + '/state');
    if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
    if (state.seq === since) {
      board = snapshot.leaderboard;
      renderBoard();
    }
    for (const item of snapshot.chat) addChat(item);
    renderSummary(snapshot.summary);
    showVoiceAsk(snapshot.voiceEnabled);
    for (const ball of snapshot.balls) {
      if (ball.commentarySource !== 'pending') patchCommentary({ ...ball, ballSeq: ball.seq });
    }
  } catch {
    // Live messages can continue even if this auxiliary refresh fails.
  }
}

function retry() {
  clearTimeout(timer);
  connection(navigator.onLine ? 'connecting' : 'offline');
  timer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(5000, reconnectDelay * 2);
}

async function connect(initialLoad = false) {
  if (connecting || socket?.readyState < WebSocket.CLOSING) return;
  if (!navigator.onLine) return retry();
  if (initialLoad || !state || reconnectDelay >= 2400) {
    connecting = true;
    try {
      const snapshot = await api(base + '/state');
      if (initialLoad || !state || snapshot.match.seq < state.seq) renderSnapshot(snapshot);
      $('page-error').hidden = true;
    } catch {
      if (!state) {
        $('page-error').hidden = false;
        message('page-error', 'The match is temporarily unavailable. Retrying…', true);
        return retry();
      }
    } finally {
      connecting = false;
    }
  }
  connection('connecting');
  const address = new URL('/ws', location.href);
  address.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  address.searchParams.set('matchId', 'demo');
  address.searchParams.set('since', state.seq);
  const ws = new WebSocket(address);
  socket = ws;
  lastContact = Date.now();
  ws.addEventListener('message', ({ data }) => {
    if (socket !== ws) return;
    lastContact = Date.now();
    const event = JSON.parse(data);
    if (event.type === 'ball') {
      if (event.seq <= state.seq) return;
      if (event.seq !== state.seq + 1) return ws.close();
      state = { ...state, seq: event.seq, score: event.score, innings: event.innings, window: event.window };
      balls = [...balls, event].slice(-36);
      if (!connected) return;
      renderScore();
      renderFeed();
      renderPrediction();
      cacheScore();
    } else if (event.type === 'ready') {
      reconnectDelay = 300;
      renderScore();
      renderFeed();
      connection('live');
      cacheScore();
      void refreshAfterReplay(ws);
    } else if (event.type === 'commentary') patchCommentary(event);
    else if (event.type === 'innings-summary') {
      renderSummary(event.summary);
      cacheScore();
    }
    else if (event.type === 'chat') addChat(event.message);
    else if (event.type === 'leaderboard') {
      board = event.leaderboard;
      renderBoard();
    }
  });
  ws.addEventListener('error', () => ws.close());
  ws.addEventListener('close', () => {
    if (socket === ws) retry();
  });
}

window.addEventListener('online', () => {
  clearTimeout(timer);
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  else void connect();
});
window.addEventListener('offline', () => {
  connection('offline');
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
});
setInterval(() => {
  if (socket && socket.readyState < WebSocket.CLOSING && Date.now() - lastContact > 12_000) socket.close();
}, 3000);

async function fetchPicks() {
  if (!account) return;
  const activeToken = account.token;
  try {
    const data = await api(base + '/predictions', { auth: true });
    if (account?.token === activeToken) picks = new Map(data.predictions.map(pick => [pickKey(pick), pick]));
  } catch (error) {
    if (error.status === 401 && account?.token === activeToken) {
      account = null;
      picks.clear();
      saveLocal(ACCOUNT_KEY, null);
    }
  }
  renderAccount();
}

function openAccount() {
  const signedIn = Boolean(account);
  $('account-title').textContent = signedIn ? account.user.name : authMode === 'signup' ? 'Create an account' : 'Sign in';
  $('account-description').textContent = signedIn ? account.user.email : 'Make predictions and join fan chat.';
  $('account-form').hidden = signedIn;
  $('account-toggle').hidden = signedIn;
  $('logout').hidden = !signedIn;
  $('name-field').hidden = authMode !== 'signup';
  $('account-form').elements.name.required = authMode === 'signup';
  $('account-form').elements.password.autocomplete = authMode === 'signup' ? 'new-password' : 'current-password';
  $('account-submit').textContent = authMode === 'signup' ? 'Create account' : 'Sign in';
  $('account-toggle').textContent = authMode === 'signup' ? 'Already have an account? Sign in' : 'Create an account';
  message('account-status', '');
  if (!$('account').open) $('account').showModal();
}

$('auth-button').addEventListener('click', openAccount);
$('close-account').addEventListener('click', () => $('account').close());
$('account-toggle').addEventListener('click', () => {
  authMode = authMode === 'signup' ? 'login' : 'signup';
  openAccount();
});
$('account-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = $('account-submit');
  submit.disabled = true;
  message('account-status', 'Working…');
  try {
    const data = Object.fromEntries(new FormData(event.currentTarget));
    account = await api('/api/auth/' + authMode, { method: 'POST', data });
    saveLocal(ACCOUNT_KEY, account);
    $('account-form').reset();
    $('account').close();
    renderAccount();
    await fetchPicks();
  } catch (error) {
    message('account-status', error.message, true);
  } finally {
    submit.disabled = false;
  }
});
$('logout').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', auth: true });
  } catch (error) {
    if (error.status !== 401) return message('account-status', 'Could not sign out. Try again.', true);
  }
  account = null;
  saveLocal(ACCOUNT_KEY, null);
  picks.clear();
  $('account').close();
  renderAccount();
});
$('predict-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!account) return openAccount();
  const window = state.window;
  if (!window || submittingPick) return;
  const bucket = new FormData(event.currentTarget).get('bucket');
  submittingPick = true;
  renderPrediction();
  try {
    const { prediction } = await api(base + '/predictions', { method: 'POST', auth: true, data: { ...window, bucket } });
    picks.set(pickKey(window), prediction);
    message('predict-status', 'Saved ' + bucket + ' runs for over ' + window.over + '.');
  } catch (error) {
    message('predict-status', error.message, true);
    if (error.status === 401 || error.status === 409) void fetchPicks();
  } finally {
    submittingPick = false;
    renderPrediction();
  }
});
$('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!account) return openAccount();
  const input = $('chat-input');
  const submit = event.submitter;
  submit.disabled = true;
  message('chat-status', 'Checking message…');
  try {
    const { message: sent } = await api(base + '/chat', {
      method: 'POST', auth: true, data: { text: input.value }, timeout: 25_000,
    });
    addChat(sent);
    input.value = '';
    message('chat-status', 'Message sent.');
  } catch (error) {
    message('chat-status', error.message, true);
    if (error.status === 401) void fetchPicks();
  } finally {
    submit.disabled = false;
  }
});
$('ask-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter ?? $('ask-form').querySelector('button');
  if (submit.disabled) return;
  submit.disabled = true;
  $('ask-clarification').hidden = true;
  message('answer', 'Checking the scorecard…');
  try {
    const data = await api(base + '/ask', {
      method: 'POST', data: { question: $('question').value }, timeout: 25_000,
    });
    message('answer', data.interpretedQuestion ? 'Interpreted as “' + data.interpretedQuestion + '” ' + data.answer : data.answer);
    if (data.suggestedQuestion) {
      const suggestion = $('ask-clarification');
      suggestion.textContent = data.suggestedQuestion;
      suggestion.hidden = false;
    }
  } catch (error) {
    message('answer', error.message, true);
  } finally {
    submit.disabled = false;
  }
});
function submitQuestion(question) {
  $('question').value = question;
  $('ask-form').requestSubmit();
}

for (const button of document.querySelectorAll('[data-question]')) {
  button.addEventListener('click', () => submitQuestion(button.dataset.question));
}
$('ask-clarification').addEventListener('click', event => submitQuestion(event.currentTarget.textContent));

const showVoiceAsk = bindVoiceAsk({
  button: $('ask-voice'),
  status: $('voice-status'),
  transcribe: audio => api(base + '/transcribe', { method: 'POST', audio, timeout: 25_000 }),
  onQuestion(question) {
    const form = $('ask-form');
    $('question').value = question;
    if (!form.querySelector('button[type="submit"]').disabled) form.requestSubmit();
    else message('voice-status', 'Transcript ready. Select Ask after the current answer.');
  },
});

const cached = readLocal(SNAPSHOT_KEY);
if (cached?.match && Array.isArray(cached.balls)) renderSnapshot(cached);
async function registerMatchWorker() {
  await navigator.serviceWorker.register('/sw.js');
  if (!('PushManager' in window) || !('Notification' in window)) return;
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  const button = $('wicket-alert-button');
  function render() {
    button.dataset.enabled = String(Boolean(subscription));
    button.textContent = subscription ? 'Disable wicket alerts' : 'Enable wicket alerts';
  }
  render();
  $('wicket-alerts').hidden = false;

  button.addEventListener('click', async () => {
    button.disabled = true;
    message('wicket-alert-status', '');
    try {
      if (subscription) {
        await api(base + '/push', { method: 'DELETE', data: subscription.toJSON() });
        await subscription.unsubscribe();
        subscription = null;
        message('wicket-alert-status', 'Wicket alerts are off.');
      } else {
        if (await Notification.requestPermission() !== 'granted') {
          message('wicket-alert-status', 'Allow notifications for this site in your browser settings.', true);
          return;
        }
        const { publicKey } = await api(base + '/push');
        const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
        const next = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        try {
          await api(base + '/push', { method: 'POST', data: next.toJSON() });
        } catch (error) {
          await next.unsubscribe().catch(() => {});
          throw error;
        }
        subscription = next;
        message('wicket-alert-status', 'Wicket alerts are on for this browser.');
      }
    } catch (error) {
      const detail = error.name === 'NotAllowedError'
        ? 'Use a regular browser window and allow notifications for this site.'
        : error.message || 'Wicket alerts are temporarily unavailable.';
      message('wicket-alert-status', detail, true);
    } finally {
      button.disabled = false;
      render();
    }
  });
}

if ('serviceWorker' in navigator) registerMatchWorker().catch(() => {});
renderAccount();
void fetchPicks();
void connect(true);
