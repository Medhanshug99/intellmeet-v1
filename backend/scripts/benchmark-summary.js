/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

// Safety: ensure REDIS_URL is unset and dummy Razorpay values are set; never load real MONGO_URI
delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'development';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

function loadGroqKeyOnly() {
  const envPath = path.resolve(__dirname, '../.env');
  if (fs.existsSync(envPath)) {
    const parsed = dotenv.parse(fs.readFileSync(envPath));
    if (parsed.OPENAI_API_KEY && !process.env.OPENAI_API_KEY) {
      process.env.OPENAI_API_KEY = parsed.OPENAI_API_KEY;
    }
  }
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY not found in backend/.env or environment.');
  }
}

function generateVariedTranscript(targetWords) {
  const speakers = ['Alice (PM)', 'Bob (Backend)', 'Charlie (Infra)', 'Diana (Frontend)', 'Evan (Security)'];
  const topics = [
    'search indexing latency on Postgres vs Elasticsearch',
    'JWT refresh token rotation and Redis blacklist fallback',
    'LiveKit SFU region routing for APAC and EU participants',
    'BullMQ worker concurrency and Upstash free-tier command limits',
    'Razorpay webhook signature validation and idempotency keys',
    'Groq TPM rate limiting and map-reduce transcript chunking',
    'WebSocket waiting room admission and disconnect cleanup',
    'React bundle splitting and meeting room state synchronization',
    'SOC2 audit logging for admin role changes and data exports',
    'CI pipeline test coverage using mongodb-memory-server',
  ];
  const actions = [
    'benchmarked p95 latency down from 420ms to 135ms under synthetic load',
    'flagged a potential race condition when two tabs refresh simultaneously',
    'proposed adding exponential backoff with a 5 second base delay',
    'agreed to finalize the API contract by Thursday afternoon',
    'identified a dependency on the security review before Friday release',
    'confirmed the schema migration can run online without locking writes',
    'volunteered to write integration tests covering 429 and 503 responses',
    'asked whether we should cap single-pass prompts at 2500 max_tokens',
    'suggested deduplicating extracted tasks by normalized text and owner',
    'noted that mobile Safari drops WebRTC audio unless iceRestart fires',
  ];
  const decisions = [
    'We will ship the patch behind a feature flag on Wednesday.',
    'Let us assign that follow-up to Bob with high priority.',
    'Charlie will own the monitoring dashboard before next sprint.',
    'Diana will verify the UI toast once the backend emits summary-status.',
    'Evan approved the token redaction rules for error logs.',
  ];

  const lines = [];
  let wordCount = 0;
  let turn = 0;

  while (wordCount < targetWords) {
    const s = speakers[turn % speakers.length];
    const t = topics[(turn * 3 + Math.floor(turn / 5)) % topics.length];
    const a = actions[(turn * 7 + Math.floor(turn / 3)) % actions.length];
    const d = decisions[(turn * 2 + Math.floor(turn / 7)) % decisions.length];
    const timestamp = `${String(Math.floor(turn / 60)).padStart(2, '0')}:${String(turn % 60).padStart(2, '0')}`;

    const line = `[${timestamp}] ${s}: Regarding ${t} (agenda item #${turn + 1}), I ${a}. ${d}`;
    lines.push(line);
    wordCount += line.split(/\s+/).length;
    turn += 1;
  }

  return { transcript: lines.join('\n'), actualWords: wordCount };
}

function checkSchemaSane(summaryDoc) {
  const requiredKeys = ['overview', 'keyDecisions', 'blockers', 'openQuestions', 'followUps', 'sentiment', 'tasks'];
  const hasAllKeys = requiredKeys.every((k) => summaryDoc && summaryDoc[k] !== undefined);
  const saneContent = Boolean(
    summaryDoc &&
    typeof summaryDoc.overview === 'string' &&
    summaryDoc.overview.trim().length > 10 &&
    Array.isArray(summaryDoc.tasks)
  );
  return { hasAllKeys, saneContent };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  loadGroqKeyOnly();
  const memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  const User = require('../src/models/User');
  const Meeting = require('../src/models/Meeting');
  const AiSummary = require('../src/models/AiSummary');
  const Task = require('../src/models/Task');
  const aiService = require('../src/services/ai.service');
  const { runSummaryWithoutRedis } = require('../src/services/meeting.service');

  await connectDB();

  const host = await User.create({
    email: 'bench.host@example.com',
    displayName: 'Benchmark Host',
    role: 'HOST',
  });

  const sizes = [2000, 6000, 9000];
  const results = [];

  try {
    for (let idx = 0; idx < sizes.length; idx += 1) {
      const targetWords = sizes[idx];
      const { transcript, actualWords } = generateVariedTranscript(targetWords);
      const meeting = await Meeting.create({
        workspaceId: new mongoose.Types.ObjectId(),
        hostId: host._id,
        title: `Benchmark ${targetWords}w`,
        status: 'LIVE',
      });

      console.log(`\n=== Running ${targetWords}-word benchmark (actual words: ${actualWords}, chars: ${transcript.length}) ===`);

      // Instrument processMeetingTranscript call to capture rateLimitWaits/rateLimitWaitMs even on runSummaryWithoutRedis
      let capturedRateStats = { waits: 0, waitMs: 0 };
      const origProcess = aiService.processMeetingTranscript;
      aiService.processMeetingTranscript = async (...args) => {
        const res = await origProcess(...args);
        capturedRateStats = {
          waits: res.rateLimitWaits || 0,
          waitMs: res.rateLimitWaitMs || 0,
        };
        return res;
      };

      const startMs = Date.now();
      let outcome;
      try {
        outcome = await runSummaryWithoutRedis(meeting, transcript);
      } finally {
        aiService.processMeetingTranscript = origProcess;
      }
      const totalMs = Date.now() - startMs;

      const summaryDoc = await AiSummary.findOne({ meetingId: meeting._id }).lean();
      const tasks = await Task.find({ meetingId: meeting._id }).lean();
      const combinedForSchema = summaryDoc ? { ...summaryDoc, tasks } : null;
      const { hasAllKeys, saneContent } = checkSchemaSane(combinedForSchema);

      const row = {
        targetWords,
        actualWords,
        status: outcome.status,
        totalMs,
        chunkCount: summaryDoc ? summaryDoc.chunkCount : null,
        rateLimitWaits: capturedRateStats.waits,
        rateLimitWaitMs: capturedRateStats.waitMs,
        hasAllKeys,
        saneContent,
        taskCount: tasks.length,
        failureReason: outcome.failureReason || null,
      };
      results.push(row);
      console.log('Result:', JSON.stringify(row));

      if (idx < sizes.length - 1) {
        console.log('Pausing 65000ms for TPM window reset...');
        await sleep(65000);
      }
    }

    console.log('\n=== BENCHMARK SUMMARY (RAW) ===');
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await mongoose.disconnect();
    await memServer.stop();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('BENCHMARK ERROR:', err);
    process.exit(1);
  });
