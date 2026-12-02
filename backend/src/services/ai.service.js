const { OpenAI } = require('openai');
const { UnrecoverableError } = require('bullmq');

const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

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

const processMeetingTranscript = async (transcript) => {
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === 'your_openai_api_key_here') {
    throw new NonRetryableError('OPENAI_API_KEY is not configured in the environment.', {
      statusCode: 401,
      reason: 'OPENAI_API_KEY not configured',
    });
  }

  const prompt = `You are an expert meeting analyst AI. Your job is to produce an extremely comprehensive and actionable summary of the following meeting transcript.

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

  try {
    const response = await getOpenAI().chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      reasoning_effort: 'low',
      max_tokens: 8192,
    });

    const resultText = response.choices[0].message.content;
    let resultJson;
    try {
      resultJson = parseJsonFromResponse(resultText);
    } catch (parseErr) {
      console.warn('[AI Service] Initial JSON parse failed; attempting single in-call repair...');
      try {
        resultJson = await repairJsonOnce(resultText, GROQ_MODEL);
      } catch (repairErr) {
        throw new NonRetryableError(repairErr.message, {
          reason: 'JSON parse failed after repair attempt',
          isJsonParseError: true,
        });
      }
    }

    return {
      overview: resultJson.overview || 'No overview generated.',
      keyDecisions: resultJson.keyDecisions || [],
      blockers: resultJson.blockers || [],
      openQuestions: resultJson.openQuestions || [],
      followUps: resultJson.followUps || [],
      sentiment: resultJson.sentiment || 'neutral',
      tasks: resultJson.tasks || [],
    };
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

module.exports = {
  GROQ_MODEL,
  NonRetryableError,
  classifyError,
  parseRetryAfterMs,
  parseJsonFromResponse,
  repairJsonOnce,
  getOpenAI,
  processMeetingTranscript,
  askInMeetingBot,
};
