const test = require('node:test');
const assert = require('node:assert/strict');
const { UnrecoverableError } = require('bullmq');
const { classifyError, NonRetryableError } = require('../src/services/ai.service');

test('classifyError: 429 with numeric retry-after header (Headers.get)', () => {
  const err = {
    status: 429,
    message: 'Too Many Requests',
    headers: {
      get: (k) => (k.toLowerCase() === 'retry-after' ? '12' : null),
    },
  };
  const res = classifyError(err);
  assert.equal(res.retryable, true);
  assert.equal(res.statusCode, 429);
  assert.equal(res.retryAfterMs, 12000);
});

test('classifyError: 429 with plain object Retry-After header', () => {
  const err = {
    statusCode: 429,
    headers: { 'Retry-After': '2.5' },
  };
  const res = classifyError(err);
  assert.equal(res.retryable, true);
  assert.equal(res.statusCode, 429);
  assert.equal(res.retryAfterMs, 2500);
});

test('classifyError: 5xx errors are retryable', () => {
  for (const status of [500, 502, 503, 504]) {
    const res = classifyError({ status, message: 'Server error' });
    assert.equal(res.retryable, true);
    assert.equal(res.statusCode, status);
  }
});

test('classifyError: timeouts and network errors are retryable', () => {
  assert.equal(classifyError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }).retryable, true);
  assert.equal(classifyError({ code: 'ECONNRESET', message: 'socket hang up' }).retryable, true);
  assert.equal(classifyError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }).retryable, true);
  assert.equal(classifyError({ name: 'APIConnectionTimeoutError', message: 'Request timed out.' }).retryable, true);
  assert.equal(classifyError({ name: 'AbortError', message: 'The operation was aborted' }).retryable, true);
});

test('classifyError: 400, 401, 403, 404, 413 are non-retryable', () => {
  for (const status of [400, 401, 403, 404, 413]) {
    const res = classifyError({ status, message: `HTTP ${status}` });
    assert.equal(res.retryable, false);
    assert.equal(res.statusCode, status);
  }
});

test('classifyError: JSON parse failures and NonRetryableError / UnrecoverableError are non-retryable', () => {
  const jsonErr = new Error('Failed to parse');
  jsonErr.isJsonParseError = true;
  assert.equal(classifyError(jsonErr).retryable, false);

  const nonRetryable = new NonRetryableError('bad payload', { statusCode: 400 });
  assert.equal(nonRetryable instanceof UnrecoverableError, true);
  assert.equal(classifyError(nonRetryable).retryable, false);
});
