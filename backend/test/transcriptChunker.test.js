const test = require('node:test');
const assert = require('node:assert/strict');
const {
  estimateTokens,
  chunkTranscript,
  deduplicateTasks,
  PerModelTokenBucketLimiter,
} = require('../src/services/transcriptChunker');

test('estimateTokens approximates chars / 4', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('a'.repeat(400)), 100);
});

test('chunkTranscript handles empty/whitespace and produces no empty chunks', () => {
  assert.deepEqual(chunkTranscript(''), []);
  assert.deepEqual(chunkTranscript('   \n\n  \t '), []);
});

test('chunkTranscript splits on speaker-turn boundaries with overlap and respects chunkTokens', () => {
  const lines = [];
  for (let i = 1; i <= 20; i += 1) {
    lines.push(`Speaker ${i % 2 === 0 ? 'Alice' : 'Bob'}: Turn number ${i} discussing API latency and database indexing details.`);
  }
  const transcript = lines.join('\n');

  const chunks = chunkTranscript(transcript, { chunkTokens: 150, overlapTokens: 35 });
  assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);

  for (const chunk of chunks) {
    assert.ok(chunk.trim().length > 0, 'Chunk must not be empty');
    assert.ok(estimateTokens(chunk) <= 155, `Chunk exceeded token bound: ${estimateTokens(chunk)}`);
  }

  // Verify overlap: last line of chunk[0] appears at start of chunk[1]
  const chunk0Lines = chunks[0].split('\n');
  const lastLine0 = chunk0Lines[chunk0Lines.length - 1];
  assert.ok(chunks[1].startsWith(lastLine0), 'Expected trailing line overlap between chunk 0 and chunk 1');
});

test('chunkTranscript splits oversized single line without newlines into non-empty chunks', () => {
  const longLine = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const chunks = chunkTranscript(longLine, { chunkTokens: 100, overlapTokens: 20 });
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.trim().length > 0);
    assert.ok(estimateTokens(chunk) <= 105);
  }
});

test('deduplicateTasks removes duplicates by normalized text and owner', () => {
  const tasks = [
    { content: 'Update the API schema.', ownerName: 'Alice', priority: 'HIGH' },
    { content: '  update the api schema  ', ownerName: 'alice', priority: 'MEDIUM' },
    { content: 'Update the API schema.', ownerName: 'Bob', priority: 'LOW' },
  ];
  const deduped = deduplicateTasks(tasks);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].ownerName, 'Alice');
  assert.equal(deduped[1].ownerName, 'Bob');
});

test('PerModelTokenBucketLimiter paces calls with fake clock and tracks per-model buckets', async () => {
  let fakeNow = 1_000_000;
  const logs = [];
  const sleeps = [];

  const limiter = new PerModelTokenBucketLimiter({
    tpmBudget: 8000,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    logger: { log: (msg) => logs.push(msg) },
  });

  // First call: 4500 tokens on model-a -> immediate, 3500 remaining
  const r1 = await limiter.acquire('model-a', 4500);
  assert.equal(r1.waitedMs, 0);

  // Different model-b has its own full 8000 bucket -> immediate
  const rOther = await limiter.acquire('model-b', 4500);
  assert.equal(rOther.waitedMs, 0);

  // Second call on model-a: needs 4500, only 3500 left -> deficit 1000 tokens
  // Refill rate = 8000 / 60000 = 2/15 tokens/ms -> 1000 / (8000/60000) = 7500ms
  const r2 = await limiter.acquire('model-a', 4500);
  assert.equal(r2.waitedMs, 7500);
  assert.deepEqual(sleeps, [7500]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Waiting 7500ms for model model-a/);

  const stats = limiter.getStats();
  assert.equal(stats.waitCount, 1);
  assert.equal(stats.totalWaitMs, 7500);
});
