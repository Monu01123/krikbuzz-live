import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketFor, deliver, newInnings, predictionWindows } from '../src/cricket.js';
import { openStore } from '../src/store.js';

const dot = { batRuns: 0, extraRuns: 0, wicket: false, kind: 'dot' };
const wide = { batRuns: 0, extraRuns: 1, wicket: false, kind: 'wide' };
const single = { batRuns: 1, extraRuns: 0, wicket: false, kind: 'single' };
const six = { batRuns: 6, extraRuns: 0, wicket: false, kind: 'six' };

test('wide affects runs and locks the over without increasing legal deliveries', () => {
  const { state, ball } = deliver(newInnings(), wide, 1);
  assert.equal(ball.score.overs, '0.0');
  assert.equal(ball.score.runs, 1);
  assert.equal(ball.legal, false);
  assert.deepEqual(predictionWindows(state), [{ innings: 1, over: 2 }]);
});

test('rotation, legal overs, and run rate use the actual deliveries', () => {
  let state = newInnings();
  const first = deliver(state, single, 1);
  state = first.state;
  const second = deliver(state, dot, 2);
  assert.notEqual(first.ball.batter, second.ball.batter);
  state = second.state;
  for (let seq = 3; seq <= 6; seq++) state = deliver(state, dot, seq).state;
  const { ball } = deliver(state, six, 7);
  assert.equal(ball.batter, first.ball.batter);
  assert.equal(ball.score.overs, '1.1');
  assert.equal(ball.score.runRate, 6);
});

test('a match loops through two innings and never resets the sequence', () => {
  let state = newInnings();
  for (let seq = 1; seq <= 30; seq++) state = deliver(state, dot, seq).state;
  assert.equal(state.ended, true);
  const chase = deliver(state, six, 31);
  assert.equal(chase.ball.innings, 2);
  assert.equal(chase.ball.score.target, 1);
  assert.equal(chase.state.ended, true);
  const next = deliver(chase.state, dot, 32);
  assert.equal(next.ball.seq, 32);
  assert.equal(next.ball.score.edition, 2);
  assert.equal(next.ball.score.target, null);
});

test('over settlement is in the delivery transaction and scores adjacent buckets', () => {
  const store = openStore(':memory:');
  try {
    const pick = { innings: 1, over: 1 };
    for (const [id, bucket] of ['0-5', '6-10', '11+'].entries()) {
      const user = { id: id + 1 };
      store.db.prepare("INSERT INTO users VALUES (?, ?, ?, '', 'fan')").run(user.id, id + '@x.in', 'Fan ' + id);
      store.addPrediction(user, { ...pick, bucket });
    }
    store.addBall(wide, false);
    assert.throws(() => store.addPrediction({ id: 1 }, { ...pick, bucket: '0-5' }), { status: 409 });
    for (let index = 0; index < 5; index++) store.addBall(dot, false);
    assert.deepEqual(store.leaderboard(), []);
    store.addBall(dot, false);
    assert.deepEqual(store.leaderboard().map(row => row.points), [10, 3, 0]);
    assert.equal(bucketFor(5), '0-5');
    assert.equal(bucketFor(10), '6-10');
    assert.equal(bucketFor(11), '11+');
  } finally {
    store.db.close();
  }
});

test('each completed innings has three highlights from stored deliveries', () => {
  const store = openStore(':memory:');
  try {
    for (let index = 0; index < 30; index++) store.addBall(dot, false);
    assert.deepEqual(store.latestSummary(), {
      innings: 1,
      highlights: [
        'MUM finished on 0/0 after 5.0 overs.',
        'The batters scored no runs off the bat.',
        'MUM hit 0 fours and 0 sixes.',
      ],
      source: 'scorecard',
    });
  } finally {
    store.db.close();
  }
});

test('replay replaces unverified commentary saved by earlier versions', () => {
  const store = openStore(':memory:');
  try {
    const ball = store.addBall(single, true);
    store.updateCommentary(ball.seq, 'One run as Aarav Rao flicks it to midwicket.', 'ai');
    const [replayed] = store.balls(0, 1);
    assert.equal(replayed.commentary, 'One run goes on the board.');
    assert.equal(replayed.commentarySource, 'scorecard');
  } finally {
    store.db.close();
  }
});
