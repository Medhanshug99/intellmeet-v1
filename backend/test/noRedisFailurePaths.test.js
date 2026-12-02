const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'development';
process.env.OPENAI_API_KEY = 'dummy-test-key-for-mocked-groq';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

let memServer;
let Meeting;
let AiSummary;
let User;
let aiService;
let runSummaryWithoutRedis;

const VALID_JSON_RESPONSE = {
  choices: [
    {
      message: {
        content: JSON.stringify({
          overview: 'Recovered summary after transient failure.',
          keyDecisions: ['Ship fix'],
          blockers: [],
          openQuestions: [],
          followUps: [],
          sentiment: 'productive',
          tasks: [{ content: 'Verify retry logs', ownerName: 'Alice', priority: 'HIGH' }],
        }),
      },
    },
  ],
};

test.before(async () => {
  memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  await connectDB();

  User = require('../src/models/User');
  Meeting = require('../src/models/Meeting');
  AiSummary = require('../src/models/AiSummary');
  aiService = require('../src/services/ai.service');
  ({ runSummaryWithoutRedis } = require('../src/services/meeting.service'));
});

test.after(async () => {
  await mongoose.disconnect();
  if (memServer) await memServer.stop();
});

async function createTestMeeting(label) {
  const user = await User.create({
    email: `${label}.${Date.now()}@example.com`,
    displayName: `Host ${label}`,
    role: 'HOST',
  });
  return Meeting.create({
    workspaceId: new mongoose.Types.ObjectId(),
    hostId: user._id,
    title: `Failure Path Test ${label}`,
    status: 'LIVE',
  });
}

test('(a) 429 with retry-after recovers to DRAFT after 1 retry', async () => {
  const meeting = await createTestMeeting('429');
  const client = aiService.getOpenAI();
  let calls = 0;

  client.chat.completions.create = async () => {
    calls += 1;
    if (calls === 1) {
      const err = new Error('Rate limit exceeded');
      err.status = 429;
      err.headers = { 'retry-after': '1' };
      throw err;
    }
    return VALID_JSON_RESPONSE;
  };

  const outcome = await runSummaryWithoutRedis(meeting, 'Alice: Let us test 429 recovery.');
  const doc = await AiSummary.findOne({ meetingId: meeting._id }).lean();

  assert.equal(outcome.status, 'DRAFT');
  assert.equal(outcome.attempts, 2);
  assert.equal(calls, 2);
  assert.equal(doc.status, 'DRAFT');
  assert.equal(doc.attempts, 2);
});

test('(b) Network error (ECONNRESET) recovers to DRAFT after retry', async () => {
  const meeting = await createTestMeeting('net');
  const client = aiService.getOpenAI();
  let calls = 0;

  client.chat.completions.create = async () => {
    calls += 1;
    if (calls === 1) {
      const err = new Error('read ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    return VALID_JSON_RESPONSE;
  };

  const outcome = await runSummaryWithoutRedis(meeting, 'Bob: Testing network reset recovery.');
  const doc = await AiSummary.findOne({ meetingId: meeting._id }).lean();

  assert.equal(outcome.status, 'DRAFT');
  assert.equal(outcome.attempts, 2);
  assert.equal(calls, 2);
  assert.equal(doc.status, 'DRAFT');
});

test('(c) 5xx error (503) recovers to DRAFT after retry', async () => {
  const meeting = await createTestMeeting('5xx');
  const client = aiService.getOpenAI();
  let calls = 0;

  client.chat.completions.create = async () => {
    calls += 1;
    if (calls === 1) {
      const err = new Error('Service Unavailable');
      err.status = 503;
      throw err;
    }
    return VALID_JSON_RESPONSE;
  };

  const outcome = await runSummaryWithoutRedis(meeting, 'Charlie: Testing 503 recovery.');
  const doc = await AiSummary.findOne({ meetingId: meeting._id }).lean();

  assert.equal(outcome.status, 'DRAFT');
  assert.equal(outcome.attempts, 2);
  assert.equal(calls, 2);
  assert.equal(doc.status, 'DRAFT');
});

test('(d) Non-retryable 400 goes straight to FAILED with zero retries and failureReason set', async () => {
  const meeting = await createTestMeeting('400');
  const client = aiService.getOpenAI();
  let calls = 0;

  client.chat.completions.create = async () => {
    calls += 1;
    const err = new Error('Bad Request: invalid parameter');
    err.status = 400;
    throw err;
  };

  const outcome = await runSummaryWithoutRedis(meeting, 'Diana: Testing 400 immediate failure.');
  const doc = await AiSummary.findOne({ meetingId: meeting._id }).lean();

  assert.equal(outcome.status, 'FAILED');
  assert.equal(outcome.attempts, 1);
  assert.equal(calls, 1);
  assert.equal(doc.status, 'FAILED');
  assert.equal(doc.attempts, 1);
  assert.ok(doc.failureReason && doc.failureReason.includes('400'), `Expected failureReason with 400, got: ${doc.failureReason}`);
});
