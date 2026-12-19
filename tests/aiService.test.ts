import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignReplays,
  buildProviderAttempts,
  calculateDeltas,
  failureCooldownMs,
  isPlaceholderKey,
  normalizeEvaluation,
  normalizeInterviewTurn,
  parseJsonObject,
  resolveProviderOrder,
  sanitizeWebSources,
  withOnline,
  withoutDuplicateCurrentTurn
} from '../server/aiService.ts';

test('placeholder AI keys are rejected before a request is made', () => {
  assert.equal(isPlaceholderKey(''), true);
  assert.equal(isPlaceholderKey('your_gemini_api_key_here'), true);
  assert.equal(isPlaceholderKey('sk-or-v1-your_openrouter_api_key_here'), true);
  assert.equal(isPlaceholderKey('change-me'), true);
  assert.equal(isPlaceholderKey('AIzaSyRealLookingKey123'), false);
  assert.equal(isPlaceholderKey('sk-or-v1-realkey123'), false);
});

test('online model suffix is added exactly once', () => {
  assert.equal(withOnline('openrouter/free'), 'openrouter/free:online');
  assert.equal(withOnline('openrouter/free:online'), 'openrouter/free:online');
});

test('OpenRouter is first by default and explicit provider lists are honored', () => {
  const enabled = ['gemini', 'openrouter'] as const;

  assert.deepEqual(resolveProviderOrder(enabled, ''), ['openrouter', 'gemini']);
  assert.deepEqual(resolveProviderOrder(enabled, 'gemini,openrouter'), ['gemini', 'openrouter']);
  assert.deepEqual(resolveProviderOrder(enabled, 'openrouter'), ['openrouter']);
  assert.deepEqual(resolveProviderOrder(['gemini'], 'openrouter'), ['gemini']);
});

test('grounded retries stay with the same provider before moving on', () => {
  assert.deepEqual(buildProviderAttempts(['openrouter', 'gemini'], true), [
    { provider: 'openrouter', grounded: true },
    { provider: 'openrouter', grounded: false },
    { provider: 'gemini', grounded: true },
    { provider: 'gemini', grounded: false }
  ]);
  assert.deepEqual(buildProviderAttempts(['openrouter', 'gemini'], false), [
    { provider: 'openrouter', grounded: false },
    { provider: 'gemini', grounded: false }
  ]);
});

test('cooldown logic separates grounding-only errors from provider failures', () => {
  assert.equal(
    failureCooldownMs(new Error('Google Search grounding is not available on the free tier'), true),
    0
  );
  assert.ok(failureCooldownMs(new Error('RESOURCE_EXHAUSTED quota exceeded'), true) > 0);
  assert.equal(failureCooldownMs(new Error('request timed out'), true), 0);
  assert.equal(failureCooldownMs(new Error('HTTP 503 UNAVAILABLE'), true), 0);
  assert.ok(failureCooldownMs(new Error('request timed out'), false) > 0);
  assert.ok(failureCooldownMs(new Error('HTTP 503 UNAVAILABLE'), false) > 0);
});

test('JSON parsing tolerates code fences but rejects non-object output', () => {
  const parsed = parseJsonObject<{ question: string }>(
    '```json\n{"question":"Tell me about yourself"}\n```'
  );
  assert.equal(parsed.question, 'Tell me about yourself');
  assert.throws(() => parseJsonObject('plain text'));
});

test('web sources are validated, deduplicated, titled, and capped', () => {
  const sources = sanitizeWebSources([
    { title: 'Example', uri: 'https://example.com/a' },
    { title: 'Duplicate', uri: 'https://example.com/a' },
    { uri: 'http://news.example.org/story' },
    { title: 'Bad', uri: 'javascript:alert(1)' },
    ...Array.from({ length: 8 }, (_, index) => ({ title: `S${index}`, uri: `https://x.test/${index}` }))
  ]);

  assert.equal(sources.length, 6);
  assert.equal(sources[0].uri, 'https://example.com/a');
  assert.equal(sources[0].title, 'Example');
  assert.equal(sources[1].title, 'news.example.org');
  assert.equal(new Set(sources.map((source) => source.uri)).size, 6);
  assert.ok(sources.every((source) => /^https?:\/\//.test(source.uri)));
});

test('evaluation normalization rejects missing scores and fake takeaways', () => {
  const complete = {
    score: 8,
    metrics: {
      overall: 8, storytelling: 7, clarity: 8, engagement: 9, confidence: 8,
      wit: 6, spontaneity: 7, conciseness: 8, structure: 8,
      audienceAdaptation: 7, explanationQuality: 8, fillerWordsCount: 2,
      speakingPaceWPM: 130, responseRelevance: 9
    },
    oneThingToPractice: 'Use one concrete example.'
  };
  assert.equal(normalizeEvaluation(complete).metrics.overall, 8);

  const missingClarity = structuredClone(complete) as any;
  delete missingClarity.metrics.clarity;
  assert.throws(() => normalizeEvaluation(missingClarity), /missing clarity/);

  const missingTakeaway = structuredClone(complete) as any;
  delete missingTakeaway.oneThingToPractice;
  assert.throws(() => normalizeEvaluation(missingTakeaway), /missing oneThingToPractice/);
});

test('interview turn normalization rejects canned feedback and model answers', () => {
  const complete = {
    verdict: 'strong',
    feedback: 'Good, but add a concrete metric.',
    modelAnswer: 'I led a migration that cut latency by 30%.',
    score: 8,
    followUp: '',
    nextQuestion: 'How did you handle the trade-off?'
  };
  assert.equal(normalizeInterviewTurn(complete, []).score, 8);

  const missingFeedback = structuredClone(complete) as any;
  delete missingFeedback.feedback;
  assert.throws(() => normalizeInterviewTurn(missingFeedback, []), /missing feedback/);

  const missingAnswer = structuredClone(complete) as any;
  delete missingAnswer.modelAnswer;
  assert.throws(() => normalizeInterviewTurn(missingAnswer, []), /missing modelAnswer/);

  const missingScore = structuredClone(complete) as any;
  delete missingScore.score;
  assert.throws(() => normalizeInterviewTurn(missingScore, []), /missing score/);

  const missingNextQuestion = structuredClone(complete) as any;
  delete missingNextQuestion.nextQuestion;
  assert.throws(() => normalizeInterviewTurn(missingNextQuestion, []), /missing nextQuestion/);
});

test('the current turn is excluded from prior-turn history', () => {
  const history = [
    { speaker: 'AI', text: 'Tell me about a project.' },
    { speaker: 'USER', text: 'I built a reporting tool.' },
    { speaker: 'AI', text: 'What was the impact?' },
    { speaker: 'USER', text: 'It saved ten hours a week.' }
  ];

  assert.deepEqual(withoutDuplicateCurrentTurn(history, 'It saved ten hours a week.', 8), [
    { speaker: 'AI', text: 'Tell me about a project.' },
    { speaker: 'USER', text: 'I built a reporting tool.' },
    { speaker: 'AI', text: 'What was the impact?' }
  ]);
  assert.deepEqual(withoutDuplicateCurrentTurn(history, 'A different answer.', 2), [
    { speaker: 'AI', text: 'What was the impact?' },
    { speaker: 'USER', text: 'It saved ten hours a week.' }
  ]);
});

test('deltas report no baseline instead of fabricating improvement', () => {
  const previous = {
    metrics: {
      overall: 0,
      engagement: 0,
      clarity: 0,
      storytelling: 0,
      confidence: 0,
      fillerWordsCount: 0
    }
  } as any;
  const current = {
    metrics: {
      overall: 7,
      engagement: 8,
      clarity: 6,
      storytelling: 5,
      confidence: 9,
      fillerWordsCount: 2
    }
  } as any;

  const deltas = calculateDeltas(current, previous);

  assert.equal(deltas.overallChangePct, null);
  assert.equal(deltas.hookStrengthChangePct, null);
  assert.equal(deltas.clarityChangePct, null);
  assert.equal(deltas.fillerReductionPct, null);
  assert.equal(deltas.emotionalDetailChangePct, null);
  assert.equal(deltas.endingImpactChangePct, null);
});

test('replay alignment stays bounded and skips oversized transcripts', () => {
  const marker = {
    id: 'm-1',
    timestampSeconds: 0,
    label: 'Key point',
    type: 'STRONG_OPENING' as const,
    textSnippet: 'finish',
    advice: 'Lead with the result.'
  };

  // A thousand repeated words used to make every candidate start rescan the
  // whole transcript. The marker must still align to the unique ending word.
  const repeated = Array.from({ length: 1000 }, () => 'um').join(' ');
  const timings = [
    ...Array.from({ length: 1000 }, (_, index) => ({
      word: 'um', start: index, end: index + 0.5
    })),
    { word: 'finish', start: 1000, end: 1000.6 }
  ];
  const aligned = alignReplays([marker], `${repeated} finish`, timings);
  assert.equal(aligned[0].timestampSeconds, 1000);

  const oversized = alignReplays([marker], `${'word '.repeat(5001)}finish`, [
    { word: 'finish', start: 12, end: 12.5 }
  ]);
  assert.equal(oversized[0].timestampSeconds, 0);
});
