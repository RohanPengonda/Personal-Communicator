import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter, resetRateLimits } from '../server/rateLimit.ts';

function fakeRequest(ip = '127.0.0.1') {
  return { ip, socket: { remoteAddress: ip } } as any;
}

function fakeResponse() {
  const headers = new Map<string, string>();
  return {
    statusCode: 200,
    body: undefined as unknown,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    }
  };
}

test('rate limiter allows the limit, then returns 429 with Retry-After', () => {
  resetRateLimits();
  const limiter = createRateLimiter({ name: 'basic', windowMs: 60_000, max: 2 });
  const request = fakeRequest();
  let allowed = 0;

  for (let index = 0; index < 2; index += 1) {
    const response = fakeResponse();
    limiter(request, response as any, () => {
      allowed += 1;
    });
    assert.equal(response.statusCode, 200);
  }
  assert.equal(allowed, 2);

  const blocked = fakeResponse();
  let nextCalled = false;
  limiter(request, blocked as any, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.getHeader('retry-after'), '60');
  assert.equal(blocked.getHeader('ratelimit-remaining'), '0');
});

test('rate limiter keeps separate counters per client ip', () => {
  resetRateLimits();
  const limiter = createRateLimiter({ name: 'per-ip', windowMs: 60_000, max: 1 });

  const first = fakeResponse();
  limiter(fakeRequest('10.0.0.1'), first as any, () => {});
  assert.equal(first.statusCode, 200);

  const sameClient = fakeResponse();
  limiter(fakeRequest('10.0.0.1'), sameClient as any, () => {});
  assert.equal(sameClient.statusCode, 429);

  const otherClient = fakeResponse();
  limiter(fakeRequest('10.0.0.2'), otherClient as any, () => {});
  assert.equal(otherClient.statusCode, 200);
});

test('rate limiter resets after the window expires', async () => {
  resetRateLimits();
  const limiter = createRateLimiter({ name: 'window', windowMs: 20, max: 1 });

  const first = fakeResponse();
  limiter(fakeRequest(), first as any, () => {});
  assert.equal(first.statusCode, 200);

  await new Promise((done) => setTimeout(done, 25));

  const second = fakeResponse();
  limiter(fakeRequest(), second as any, () => {});
  assert.equal(second.statusCode, 200);
});
