/**
 * Token-aware transcript chunking (map-reduce) and per-model TPM rate limiting.
 *
 * Token estimation uses the standard `chars / 4` approximation for English text.
 * This is an approximation (not an exact BPE tokenizer count), so callers
 * include a safety margin against the configured TPM budget.
 */

const DEFAULT_TPM_BUDGET = 8000;
const DEFAULT_CHUNK_TOKENS = 3000;
const DEFAULT_CHUNK_OVERLAP_TOKENS = 150;
const DEFAULT_CHUNK_MODEL = 'openai/gpt-oss-20b';

function getChunkConfig() {
  const tpmBudget = Math.max(1000, Number(process.env.LLM_TPM_BUDGET) || DEFAULT_TPM_BUDGET);
  const chunkTokens = Math.max(500, Number(process.env.LLM_CHUNK_TOKENS) || DEFAULT_CHUNK_TOKENS);
  const chunkModel = process.env.GROQ_CHUNK_MODEL || DEFAULT_CHUNK_MODEL;
  return { tpmBudget, chunkTokens, chunkModel };
}

/**
 * Approximate token count using `chars / 4`.
 */
function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Split an oversized single line into smaller pieces on word boundaries
 * so no chunk exceeds maxTokens and no empty chunks are produced.
 */
function splitLongLine(line, maxTokens) {
  const maxChars = Math.max(40, maxTokens * 4);
  if (line.length <= maxChars) return [line];

  const words = line.split(/\s+/).filter(Boolean);
  const parts = [];
  let current = '';

  for (const word of words) {
    if (word.length > maxChars) {
      if (current) {
        parts.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += maxChars) {
        parts.push(word.slice(i, i + maxChars));
      }
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars) {
      parts.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Split a transcript along speaker-turn / line boundaries into chunks of
 * approximately `chunkTokens` tokens with a small trailing-line overlap.
 * Guarantees no empty chunks.
 */
function chunkTranscript(transcript, options = {}) {
  if (!transcript || typeof transcript !== 'string') return [];
  const trimmed = transcript.trim();
  if (!trimmed) return [];

  const chunkTokens = Math.max(100, options.chunkTokens || getChunkConfig().chunkTokens);
  const overlapTokens = Math.max(0, Math.min(Math.floor(chunkTokens / 3), options.overlapTokens ?? DEFAULT_CHUNK_OVERLAP_TOKENS));

  const rawLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Expand any single line that exceeds chunkTokens
  const lines = [];
  for (const line of rawLines) {
    if (estimateTokens(line) > chunkTokens) {
      lines.push(...splitLongLine(line, chunkTokens));
    } else {
      lines.push(line);
    }
  }

  const chunks = [];
  let currentLines = [];
  let currentTokens = 0;

  for (const line of lines) {
    const lineTokens = estimateTokens(line) + 1; // +1 for newline

    if (currentLines.length > 0 && currentTokens + lineTokens > chunkTokens) {
      chunks.push(currentLines.join('\n'));

      // Build overlap from the tail of currentLines
      const overlapLines = [];
      let overlapSum = 0;
      for (let i = currentLines.length - 1; i >= 0; i -= 1) {
        const t = estimateTokens(currentLines[i]) + 1;
        if (overlapSum + t > overlapTokens) break;
        overlapLines.unshift(currentLines[i]);
        overlapSum += t;
      }

      // Ensure forward progress even if overlap + next line > chunkTokens
      if (overlapSum + lineTokens > chunkTokens) {
        currentLines = [];
        currentTokens = 0;
      } else {
        currentLines = overlapLines;
        currentTokens = overlapSum;
      }
    }

    currentLines.push(line);
    currentTokens += lineTokens;
  }

  if (currentLines.length > 0) {
    const last = currentLines.join('\n').trim();
    if (last && (chunks.length === 0 || last !== chunks[chunks.length - 1])) {
      chunks.push(last);
    }
  }

  return chunks.filter((c) => c.trim().length > 0);
}

/**
 * Normalize and deduplicate tasks by normalized content and ownerName.
 */
function deduplicateTasks(tasks = []) {
  const seen = new Set();
  const result = [];

  for (const task of tasks) {
    if (!task) continue;
    const rawContent = String(task.content || task.title || '').trim();
    if (!rawContent) continue;

    const normContent = rawContent
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const normOwner = String(task.ownerName || 'Unassigned')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

    const key = `${normOwner}::${normContent}`;
    if (seen.has(key)) continue;
    seen.add(key);

    result.push({
      content: rawContent,
      ownerName: task.ownerName || 'Unassigned',
      priority: task.priority || 'MEDIUM',
    });
  }

  return result;
}

/**
 * Per-model token-bucket rate limiter to stay within LLM_TPM_BUDGET per minute.
 * Accounts for estimated input tokens + max_tokens per request.
 */
class PerModelTokenBucketLimiter {
  constructor({
    tpmBudget = DEFAULT_TPM_BUDGET,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    logger = console,
  } = {}) {
    this.tpmBudget = tpmBudget;
    this.refillRatePerMs = tpmBudget / 60000;
    this.now = now;
    this.sleep = sleep;
    this.logger = logger;
    this.buckets = new Map();
    this.waitCount = 0;
    this.totalWaitMs = 0;
  }

  _getBucket(model) {
    if (!this.buckets.has(model)) {
      this.buckets.set(model, {
        tokens: this.tpmBudget,
        lastRefillMs: this.now(),
      });
    }
    return this.buckets.get(model);
  }

  _refill(bucket) {
    const currentMs = this.now();
    const elapsed = Math.max(0, currentMs - bucket.lastRefillMs);
    if (elapsed > 0) {
      bucket.tokens = Math.min(this.tpmBudget, bucket.tokens + elapsed * this.refillRatePerMs);
      bucket.lastRefillMs = currentMs;
    }
  }

  async acquire(model, estimatedTokens) {
    const needed = Math.min(this.tpmBudget, Math.max(1, estimatedTokens));
    const bucket = this._getBucket(model);
    this._refill(bucket);

    let waitedMs = 0;
    if (bucket.tokens < needed) {
      const deficit = needed - bucket.tokens;
      waitedMs = Math.ceil(deficit / this.refillRatePerMs);
      this.waitCount += 1;
      this.totalWaitMs += waitedMs;
      this.logger.log(
        `[RateLimiter] Waiting ${waitedMs}ms for model ${model} (need ${needed} tokens, available ${Math.floor(bucket.tokens)}, budget ${this.tpmBudget} TPM)`
      );
      await this.sleep(waitedMs);
      this._refill(bucket);
    }

    bucket.tokens = Math.max(0, bucket.tokens - needed);
    return { waitedMs };
  }

  getStats() {
    return {
      waitCount: this.waitCount,
      totalWaitMs: this.totalWaitMs,
    };
  }

  resetStats() {
    this.waitCount = 0;
    this.totalWaitMs = 0;
  }
}

module.exports = {
  DEFAULT_TPM_BUDGET,
  DEFAULT_CHUNK_TOKENS,
  DEFAULT_CHUNK_OVERLAP_TOKENS,
  DEFAULT_CHUNK_MODEL,
  getChunkConfig,
  estimateTokens,
  chunkTranscript,
  deduplicateTasks,
  PerModelTokenBucketLimiter,
};
