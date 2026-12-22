export const TEAMS = [
  {
    code: 'MUM', name: 'Mumbai', color: '#5c88ff',
    players: ['Aarav Rao', 'Rohan Desai', 'Kabir Mehta', 'Vihaan Shah', 'Dev Patil',
      'Arjun Joshi', 'Ishaan Kulkarni', 'Dhruv Naik', 'Aditya Iyer', 'Neel Sane', 'Yash Pawar'],
  },
  {
    code: 'CHE', name: 'Chennai', color: '#ffcf58',
    players: ['Kavin Raman', 'Naren Kumar', 'Vikram Das', 'Sanjay Mani', 'Akash Ravi',
      'Hari Prasad', 'Surya Anand', 'Pranav Raj', 'Bala Kannan', 'Rishi Moorthy', 'Sid Nair'],
  },
];
export const MAX_OVERS = 5;
export const BUCKETS = ['0-5', '6-10', '11+'];
export const MATCH = {
  id: 'demo', name: 'Mumbai vs Chennai', venue: 'Wankhede Stadium, Mumbai',
  series: 'Night League', status: 'live', maxOvers: MAX_OVERS,
  teams: TEAMS.map(({ players, ...team }) => team),
};

const outcomes = [
  { batRuns: 0, extraRuns: 0, wicket: false, kind: 'dot' },
  { batRuns: 1, extraRuns: 0, wicket: false, kind: 'single' },
  { batRuns: 2, extraRuns: 0, wicket: false, kind: 'two' },
  { batRuns: 3, extraRuns: 0, wicket: false, kind: 'three' },
  { batRuns: 4, extraRuns: 0, wicket: false, kind: 'four' },
  { batRuns: 6, extraRuns: 0, wicket: false, kind: 'six' },
  { batRuns: 0, extraRuns: 1, wicket: false, kind: 'wide' },
  { batRuns: 0, extraRuns: 1, wicket: false, kind: 'no-ball' },
  { batRuns: 0, extraRuns: 0, wicket: true, kind: 'wicket' },
];

const weights = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 3, 4, 4, 4, 4,
  5, 5, 6, 7, 8, 8];

export function generateOutcome(random = Math.random) {
  return outcomes[weights[Math.floor(random() * weights.length)]];
}

export function newInnings(innings = 1, target = null) {
  return {
    innings, inningsNumber: 1 + (innings - 1) % 2, edition: Math.ceil(innings / 2),
    battingIndex: (innings - 1) % 2, target, runs: 0, wickets: 0,
    legalBalls: 0, overRuns: 0, overDeliveries: 0,
    striker: 0, nonStriker: 1, nextBatter: 2, ended: false,
  };
}

export function nextInnings(state) {
  return newInnings(state.innings + 1, state.inningsNumber === 1 ? state.runs + 1 : null);
}

export function bucketFor(runs) {
  return BUCKETS[runs <= 5 ? 0 : runs <= 10 ? 1 : 2];
}

export function predictionWindows(state) {
  if (state.ended) return [{ innings: state.innings + 1, over: 1 }];
  const over = Math.floor(state.legalBalls / 6) + 1;
  const windows = [];
  if (state.overDeliveries === 0) windows.push({ innings: state.innings, over });
  if (over < MAX_OVERS) windows.push({ innings: state.innings, over: over + 1 });
  return windows;
}

export function scoreOf(state) {
  const { runs, wickets, legalBalls, target, battingIndex, inningsNumber, edition, ended } = state;
  const overs = Math.floor(legalBalls / 6) + '.' + legalBalls % 6;
  return {
    runs, wickets, legalBalls, overs, runRate: legalBalls ? +(runs * 6 / legalBalls).toFixed(2) : 0,
    target, batting: TEAMS[battingIndex].code, bowling: TEAMS[1 - battingIndex].code,
    inningsNumber, edition, ended,
  };
}

export function deliver(previous, outcome, seq, now = Date.now()) {
  const state = previous.ended ? nextInnings(previous) : { ...previous };
  const over = Math.floor(state.legalBalls / 6) + 1;
  const ballInOver = state.legalBalls % 6 + 1;
  const legal = outcome.extraRuns === 0;
  const runs = outcome.batRuns + outcome.extraRuns;
  const batter = TEAMS[state.battingIndex].players[state.striker];
  const bowler = TEAMS[1 - state.battingIndex].players[11 - over];
  state.runs += runs;
  state.overRuns += runs;
  state.overDeliveries += 1;
  if (legal) state.legalBalls += 1;
  if (outcome.wicket) {
    state.wickets += 1;
    state.striker = state.nextBatter++;
  }
  if (outcome.batRuns % 2) [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  const overComplete = legal && state.legalBalls % 6 === 0;
  const overRuns = state.overRuns;
  if (overComplete) {
    [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
    state.overDeliveries = 0;
    state.overRuns = 0;
  }
  state.ended = state.legalBalls === MAX_OVERS * 6 || state.wickets === 10
    || (state.target !== null && state.runs >= state.target);
  const ball = {
    type: 'ball', matchId: 'demo', seq, innings: state.innings, over, ballInOver,
    label: (over - 1) + '.' + ballInOver, legal, runs, ...outcome, batter, bowler,
    overComplete, overRuns, score: scoreOf(state), window: predictionWindows(state)[0] ?? null,
    createdAt: now,
  };
  return { state, ball };
}

export const DESCRIPTIONS = {
  dot: 'A dot ball keeps the score still.',
  single: 'One run goes on the board.',
  two: 'Two runs added.',
  three: 'Three runs for the batting side.',
  four: 'Four runs off the bat.',
  six: 'Six runs off the bat.',
  wide: 'Wide called, with an extra run added.',
  'no-ball': 'No-ball called, with an extra run added.',
  wicket: 'Wicket! The batting side loses a batter.',
};

const RUNS_SPELLED = { 1: 'one run', 2: 'two runs', 3: 'three runs', 4: 'four runs', 6: 'six runs' };

export function commentaryOptions({ kind, batter, bowler, batRuns, extraRuns, wicket, seq }) {
  let alternatives;
  if (wicket) {
    alternatives = [batter + ' is out.', 'A wicket falls as ' + batter + ' departs.'];
  } else if (extraRuns) {
    const label = kind === 'wide' ? 'Wide' : 'No-ball';
    alternatives = [label + ' from ' + bowler + ', one extra run.',
      'One extra run after a ' + label.toLowerCase() + ' is called.'];
  } else if (batRuns) {
    const runs = RUNS_SPELLED[batRuns];
    alternatives = [batter + ' scores ' + runs + ' off ' + bowler + '.',
      runs[0].toUpperCase() + runs.slice(1) + ' for ' + batter + '.'];
  } else {
    alternatives = ['A dot ball from ' + bowler + '.', batter + ' scores no runs on that delivery.'];
  }
  const lines = [...alternatives, DESCRIPTIONS[kind]];
  const offset = seq % lines.length;
  return [...lines.slice(offset), ...lines.slice(0, offset)];
}
