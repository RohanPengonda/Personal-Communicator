import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProviderAttempts,
  calculateDeltas,
  failureCooldownMs,
  isPlaceholderKey,
  parseJsonObject,
  resolveProviderOrder,
  sanitizeWebSources,
  withOnline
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
