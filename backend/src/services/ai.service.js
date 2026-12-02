const { OpenAI } = require('openai');
const { UnrecoverableError } = require('bullmq');
const {
  getChunkConfig,
  estimateTokens,
  chunkTranscript,
  deduplicateTasks,
  PerModelTokenBucketLimiter,
} = require('./transcriptChunker');

const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const SINGLE_PASS_MAX_TOKENS = 2500;
const MAP_MAX_TOKENS = 1500;
const REDUCE_MAX_TOKENS = 2500;

class NonRetryableError extends UnrecoverableError {
  constructor(message, { statusCode = null, reason = null, isJsonParseError = false } = {}) {
    super(message);
    this.name = 'NonRetryableError';
    this.unrecoverable = true;
    this.retryable = false;
    this.statusCode = statusCode;
    this.reason = reason || message;
    this.isJsonParseError = isJsonParseError;
  }
}

const RETRYABLE_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 403, 404, 413]);

function parseRetryAfterMs(headers) {
  if (!headers) return null;
  let raw = null;
  if (typeof headers.get === 'function') {
    raw = headers.get('retry-after');
  } else if (typeof headers === 'object') {
    raw = headers['retry-after'] ?? headers['Retry-After'] ?? null;
  }
  if (raw == null || raw === '') return null;

  const num = Number(raw);
  if (!Number.isNaN(num) && num >= 0) {
    return Math.ceil(num * 1000);
  }

  const parsedDate = Date.parse(String(raw));
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

function classifyError(err) {
  if (!err) {
    return { retryable: false, statusCode: null, reason: 'Unknown error', retryAfterMs: null };
  }

  const statusCode = err.status ?? err.statusCode ?? (err.response && err.response.status) ?? null;
  const code = err.code ?? (err.cause && err.cause.code) ?? null;
  const headers = err.headers ?? (err.response && err.response.headers) ?? null;
  const retryAfterMs = statusCode === 429 ? parseRetryAfterMs(headers) : null;

  if (
    err instanceof NonRetryableError ||
    err instanceof UnrecoverableError ||
    err.isJsonParseError ||
    code === 'AI_JSON_PARSE_ERROR'
  ) {
    return {
      retryable: false,
      statusCode,
      reason: err.reason || err.message || 'Non-retryable AI error',
      retryAfterMs: null,
    };
  }

  if (statusCode === 429) {
    return {
      retryable: true,
      statusCode: 429,
      reason: 'Rate limited by Groq API (429)',
      retryAfterMs,
    };
  }

  if (typeof statusCode === 'number' && statusCode >= 500 && statusCode < 600) {
    return {
      retryable: true,
      statusCode,
      reason: `Groq server error (${statusCode})`,
      retryAfterMs: null,
    };
  }

  if (typeof statusCode === 'number' && NON_RETRYABLE_STATUS_CODES.has(statusCode)) {
    return {
      retryable: false,
      statusCode,
      reason: `Non-retryable client error (${statusCode})`,
      retryAfterMs: null,
    };
  }

  if (
    (code && RETRYABLE_NETWORK_CODES.has(code)) ||
    err.name === 'AbortError' ||
    err.name === 'APIConnectionError' ||
    err.name === 'APIConnectionTimeoutError' ||
    /timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|fetch failed/i.test(err.message || '')
  ) {
    return {
      retryable: true,
      statusCode,
      reason: `Network or timeout error (${code || err.name || 'network'})`,
      retryAfterMs: null,
    };
  }

  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    return {
      retryable: false,
      statusCode,
      reason: `Client error (${statusCode})`,
      retryAfterMs: null,
    };
  }

  return {
    retryable: false,
    statusCode,
    reason: err.message || 'Unclassified error',
    retryAfterMs: null,
  };
}

let _openai = null;
const getOpenAI = () => {
  if (!_openai) {
    _openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: 'https://api.groq.com/openai/v1',
    });
  }
  return _openai;
};

let _limiter = null;
let _limiterBudget = null;
function getRateLimiter() {
  const { tpmBudget } = getChunkConfig();
  if (!_limiter || _limiterBudget !== tpmBudget) {
    _limiter = new PerModelTokenBucketLimiter({ tpmBudget });
    _limiterBudget = tpmBudget;
  }
  return _limiter;
}

let _resolvedChunkModel = null;
async function resolveChunkModel() {
  if (_resolvedChunkModel) return _resolvedChunkModel;
  const { chunkModel } = getChunkConfig();
  try {
    const modelsPage = await getOpenAI().models.list();
    const ids = (modelsPage && Array.isArray(modelsPage.data))
      ? modelsPage.data.map((m) => m.id)
      : [];
    if (ids.includes(chunkModel)) {
      _resolvedChunkModel = chunkModel;
    } else {
      console.warn(`[AI Service] Chunk model "${chunkModel}" not found in models.list(); falling back to "${GROQ_MODEL}".`);
      _resolvedChunkModel = GROQ_MODEL;
    }
  } catch (err) {
    console.warn(`[AI Service] Could not verify chunk model "${chunkModel}" via models.list() (${err.message}); falling back to "${GROQ_MODEL}".`);
    _resolvedChunkModel = GROQ_MODEL;
  }
  return _resolvedChunkModel;
}

function parseJsonFromResponse(resultText) {
  const cleaned = (resultText || '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const jsonStart = cleaned.indexOf('{');
  const jsonEnd = cleaned.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1 || jsonEnd < jsonStart) {
    console.error(`[AI Service Error] JSON structure not found (raw output length: ${resultText ? resultText.length : 0})`);
    const err = new Error(`Invalid AI response format: JSON object not found (raw output length: ${resultText ? resultText.length : 0})`);
    err.isJsonParseError = true;
    err.code = 'AI_JSON_PARSE_ERROR';
    throw err;
  }
  const cleanJson = cleaned.substring(jsonStart, jsonEnd + 1);
  try {
    return JSON.parse(cleanJson);
  } catch (parseErr) {
    console.error(`[AI Service Error] JSON parse failure (raw output length: ${resultText ? resultText.length : 0}):`, parseErr.message);
    const err = new Error(`Failed to parse AI JSON response (raw output length: ${resultText ? resultText.length : 0})`);
    err.isJsonParseError = true;
    err.code = 'AI_JSON_PARSE_ERROR';
    throw err;
  }
}

async function repairJsonOnce(rawText, model = GROQ_MODEL) {
  const repairPrompt = `The following text was supposed to be a single valid JSON object matching the meeting summary schema, but failed JSON parsing. Return ONLY the repaired raw JSON object with no markdown fences or commentary:\n\n${(rawText || '').slice(0, 6000)}`;
  const repairResp = await getOpenAI().chat.completions.create({
    model,
    messages: [{ role: 'user', content: repairPrompt }],
    temperature: 0,
    reasoning_effort: 'low',
    max_tokens: 4096,
  });
  return parseJsonFromResponse(repairResp.choices[0].message.content);
}

function buildSinglePassPrompt(transcript) {
  return `You are an expert meeting analyst AI. Your job is to produce an extremely comprehensive and actionable summary of the following meeting transcript.

Analyze the transcript and extract:
1. **Overview**: A clear 3-5 sentence executive summary of what was discussed and accomplished.
2. **Key Decisions**: All decisions that were finalized or agreed upon.
3. **Action Items / Tasks**: Every task, to-do, or follow-up mentioned, with the responsible person's name (use "Unassigned" only if truly unknown).
4. **Blockers & Risks**: Anything preventing progress, risks raised, or dependencies flagged.
5. **Open Questions**: Unresolved questions or topics that need further discussion.
6. **Follow-ups**: Topics explicitly scheduled for the next meeting.
7. **Meeting Sentiment**: Overall tone (e.g., productive, tense, brainstorming, update-heavy).

Return ONLY a raw JSON object with no markdown formatting, no backticks, no explanation text:
{
  "overview": "string (3-5 sentences)",
  "keyDecisions": ["string"],
  "blockers": ["string"],
  "openQuestions": ["string"],
  "followUps": ["string"],
  "sentiment": "string",
  "tasks": [
    { "content": "Detailed task description", "ownerName": "Person's name or 'Unassigned'", "priority": "HIGH|MEDIUM|LOW" }
  ]
}

Meeting Transcript:
"""
${transcript}
"""`;
}

function buildMapPrompt(chunkText, chunkIndex, totalChunks) {
  return `You are summarizing segment ${chunkIndex + 1} of ${totalChunks} of a meeting transcript.
Extract ONLY the facts present in this segment as a compact JSON object (no markdown, no backticks):
{
  "overview": "1-2 sentence summary of this segment",
  "keyDecisions": ["string"],
  "blockers": ["string"],
  "openQuestions": ["string"],
  "followUps": ["string"],
  "sentiment": "string",
  "tasks": [
    { "content": "Task description", "ownerName": "Person's name or 'Unassigned'", "priority": "HIGH|MEDIUM|LOW" }
  ]
}

Transcript Segment:
"""
${chunkText}
"""`;
}

function buildReducePrompt(partials) {
  return `You are merging ${partials.length} partial meeting summaries into one cohesive final summary.
Merge and deduplicate overlapping points, and deduplicate tasks by task content and owner.
Return ONLY a raw JSON object (no markdown, no backticks):
{
  "overview": "string (3-5 sentences synthesizing the whole meeting)",
  "keyDecisions": ["string"],
  "blockers": ["string"],
  "openQuestions": ["string"],
  "followUps": ["string"],
  "sentiment": "string",
  "tasks": [
    { "content": "Detailed task description", "ownerName": "Person's name or 'Unassigned'", "priority": "HIGH|MEDIUM|LOW" }
  ]
}

Partial Summaries JSON:
${JSON.stringify(partials)}`;
}

async function callGroqJson({ model, prompt, maxTokens, limiter }) {
  const estimatedTokens = estimateTokens(prompt) + maxTokens;
  await limiter.acquire(model, estimatedTokens);

  const response = await getOpenAI().chat.completions.create({
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
    reasoning_effort: 'low',
    max_tokens: maxTokens,
  });

  const resultText = response.choices[0].message.content;
  try {
    return parseJsonFromResponse(resultText);
  } catch (parseErr) {
    console.warn('[AI Service] Initial JSON parse failed; attempting single in-call repair...');
    try {
      const repairTokens = Math.min(maxTokens, 2500);
      await limiter.acquire(model, estimateTokens(resultText || '') + 200 + repairTokens);
      return await repairJsonOnce(resultText, model);
    } catch (repairErr) {
      throw new NonRetryableError(repairErr.message, {
        reason: 'JSON parse failed after repair attempt',
        isJsonParseError: true,
      });
    }
  }
}

function normalizeSummaryResult(resultJson, extra = {}) {
  return {
    overview: resultJson.overview || 'No overview generated.',
    keyDecisions: Array.isArray(resultJson.keyDecisions) ? resultJson.keyDecisions : [],
    blockers: Array.isArray(resultJson.blockers) ? resultJson.blockers : [],
    openQuestions: Array.isArray(resultJson.openQuestions) ? resultJson.openQuestions : [],
    followUps: Array.isArray(resultJson.followUps) ? resultJson.followUps : [],
    sentiment: resultJson.sentiment || 'neutral',
    tasks: deduplicateTasks(Array.isArray(resultJson.tasks) ? resultJson.tasks : []),
    ...extra,
  };
}

async function reducePartialsHierarchically(partials, { model, effectiveBudget, limiter }) {
  const prompt = buildReducePrompt(partials);
  if (estimateTokens(prompt) + REDUCE_MAX_TOKENS <= effectiveBudget || partials.length <= 1) {
    return callGroqJson({ model, prompt, maxTokens: REDUCE_MAX_TOKENS, limiter });
  }

  // Split partials into batches that fit within the reduce budget
  const maxPayloadTokens = Math.max(800, effectiveBudget - REDUCE_MAX_TOKENS - 300);
  const batches = [];
  let currentBatch = [];
  let currentTokens = 0;

  for (const partial of partials) {
    const partialTokens = estimateTokens(JSON.stringify(partial));
    if (currentBatch.length >= 2 && currentTokens + partialTokens > maxPayloadTokens) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTokens = 0;
    }
    currentBatch.push(partial);
    currentTokens += partialTokens;
    if (currentBatch.length >= 2 && currentTokens >= maxPayloadTokens) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTokens = 0;
    }
  }
  if (currentBatch.length > 0) {
    if (currentBatch.length === 1 && batches.length > 0) {
      batches[batches.length - 1].push(currentBatch[0]);
    } else {
      batches.push(currentBatch);
    }
  }

  const intermediatePartials = [];
  for (const batch of batches) {
    const batchPrompt = buildReducePrompt(batch);
    const reducedBatch = await callGroqJson({
      model,
      prompt: batchPrompt,
      maxTokens: REDUCE_MAX_TOKENS,
      limiter,
    });
    intermediatePartials.push(normalizeSummaryResult(reducedBatch));
  }

  return reducePartialsHierarchically(intermediatePartials, { model, effectiveBudget, limiter });
}

const processMeetingTranscript = async (transcript) => {
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === 'your_openai_api_key_here') {
    throw new NonRetryableError('OPENAI_API_KEY is not configured in the environment.', {
      statusCode: 401,
      reason: 'OPENAI_API_KEY not configured',
    });
  }

  const { tpmBudget, chunkTokens } = getChunkConfig();
  // Leave ~8% safety margin for the chars/4 token approximation
  const effectiveBudget = Math.floor(tpmBudget * 0.92);
  const limiter = getRateLimiter();
  const startStats = limiter.getStats();

  try {
    const singlePassPrompt = buildSinglePassPrompt(transcript);
    const singlePassTokens = estimateTokens(singlePassPrompt) + SINGLE_PASS_MAX_TOKENS;

    if (singlePassTokens <= effectiveBudget) {
      const resultJson = await callGroqJson({
        model: GROQ_MODEL,
        prompt: singlePassPrompt,
        maxTokens: SINGLE_PASS_MAX_TOKENS,
        limiter,
      });
      const endStats = limiter.getStats();
      return normalizeSummaryResult(resultJson, {
        chunkCount: 1,
        model: GROQ_MODEL,
        rateLimitWaits: endStats.waitCount - startStats.waitCount,
        rateLimitWaitMs: endStats.totalWaitMs - startStats.totalWaitMs,
      });
    }

    const chunks = chunkTranscript(transcript, { chunkTokens });
    if (chunks.length === 0) {
      throw new NonRetryableError('Transcript is empty.', {
        statusCode: 400,
        reason: 'Empty transcript',
      });
    }

    const chunkModel = await resolveChunkModel();
    const partials = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const mapPrompt = buildMapPrompt(chunks[i], i, chunks.length);
      const partial = await callGroqJson({
        model: chunkModel,
        prompt: mapPrompt,
        maxTokens: MAP_MAX_TOKENS,
        limiter,
      });
      partials.push(normalizeSummaryResult(partial));
    }

    const finalJson = await reducePartialsHierarchically(partials, {
      model: GROQ_MODEL,
      effectiveBudget,
      limiter,
    });

    const endStats = limiter.getStats();
    return normalizeSummaryResult(finalJson, {
      chunkCount: chunks.length,
      model: GROQ_MODEL,
      rateLimitWaits: endStats.waitCount - startStats.waitCount,
      rateLimitWaitMs: endStats.totalWaitMs - startStats.totalWaitMs,
    });
  } catch (error) {
    const errorStatus = error.status || error.statusCode || (error.response && error.response.status) || 'N/A';
    const errorBody = error.error ? JSON.stringify(error.error) : (error.body ? JSON.stringify(error.body) : error.message);
    console.error(`[AI Service Error] Failed (Status ${errorStatus}):`, error.message, 'Body:', errorBody);

    const classified = classifyError(error);
    if (!classified.retryable) {
      if (error instanceof NonRetryableError) {
        throw error;
      }
      throw new NonRetryableError(error.message || classified.reason, {
        statusCode: classified.statusCode,
        reason: classified.reason,
        isJsonParseError: Boolean(error.isJsonParseError),
      });
    }

    error.retryable = true;
    error.statusCode = classified.statusCode;
    error.retryAfterMs = classified.retryAfterMs;
    error.classifiedReason = classified.reason;
    throw error;
  }
};

const askInMeetingBot = async (question, context) => {
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === 'your_openai_api_key_here') {
    throw new Error('OPENAI_API_KEY is not configured in the environment.');
  }

  try {
    const systemPrompt = `You are IntellBot, an intelligent AI assistant embedded in a live meeting room called IntellMeet.
Your job is to help participants during the meeting by answering questions, summarizing discussions, identifying action items, and providing insights.
Be concise, helpful, and direct. Format your responses clearly using bullet points where appropriate.
Always base your answers on the provided meeting context when relevant.`;

    const userPrompt = `Recent Meeting Context (Chat & Live Transcript):
"""
${context || 'No context available yet.'}
"""

Question: ${question}`;

    const response = await getOpenAI().chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.4,
      reasoning_effort: 'low',
      max_tokens: 2048
    });

    return response.choices[0].message.content;
  } catch (error) {
    const errorStatus = error.status || error.statusCode || (error.response && error.response.status) || 'N/A';
    const errorBody = error.error ? JSON.stringify(error.error) : (error.body ? JSON.stringify(error.body) : error.message);
    console.error(`[AI Bot Error] (Status ${errorStatus}):`, error.message, 'Body:', errorBody);
    return "Sorry, I'm having trouble processing that right now. Please try again.";
  }
};

function sanitizeFailureReason(err) {
  const raw = (err && (err.reason || err.classifiedReason || err.message)) || 'AI summary generation failed';
  const redacted = String(raw)
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(gsk_|sk-|rzp_)[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.slice(0, 200);
}

module.exports = {
  GROQ_MODEL,
  NonRetryableError,
  classifyError,
  parseRetryAfterMs,
  parseJsonFromResponse,
  repairJsonOnce,
  sanitizeFailureReason,
  getOpenAI,
  processMeetingTranscript,
  askInMeetingBot,
};
