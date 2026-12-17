import test from 'node:test';
import assert from 'node:assert/strict';

// Isolate this file before loading the AI service so no real provider key can
// silently turn this into a live network test.
process.env.GEMINI_API_KEY = '';
process.env.OPENROUTER_API_KEY = '';
process.env.AI_PROVIDER_ORDER = '';

const { generateConversationReply } = await import('../server/aiService.ts');

test('conversation replies are not faked when no AI provider is configured', async () => {
  await assert.rejects(
    () => generateConversationReply('hello', []),
    /No AI provider configured/
  );
});
