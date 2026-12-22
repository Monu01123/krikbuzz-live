export function normalizeQuestion(question) {
  return question.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'")
    .trim().replace(/[.!?]+$/, '').trim().replace(/\s+/g, ' ');
}

const SPOKEN_CORRECTIONS = [
  [/^(?:(?:what (?:is|was)|what's) (?:the )?)?(?:current )?one rate$/, 'What is the run rate?'],
  [/^(?:(?:what is|what's) (?:the )?)?current school$/, 'What is the current score?'],
  [/^how many visits have fallen$/, 'How many wickets have fallen?'],
];

export function correctCricketPhrase(question, fromVoice = false) {
  const text = normalizeQuestion(question);
  if (/^(?:(?:what (?:is|was)|what's|tell me) (?:the )?)?(?:current )?done rate(?: please)?$/.test(text)) {
    return 'What is the run rate?';
  }
  return fromVoice ? SPOKEN_CORRECTIONS.find(([pattern]) => pattern.test(text))?.[1] ?? null : null;
}
