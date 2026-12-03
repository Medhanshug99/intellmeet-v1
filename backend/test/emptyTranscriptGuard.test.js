const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'development';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

let memServer;
let User;
let Workspace;
let Meeting;
let AiSummary;
let meetingService;
let aiService;

test.before(async () => {
  memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  await connectDB();

  User = require('../src/models/User');
  Workspace = require('../src/models/Workspace');
  Meeting = require('../src/models/Meeting');
  AiSummary = require('../src/models/AiSummary');
  aiService = require('../src/services/ai.service');
  meetingService = require('../src/services/meeting.service');
});

test.after(async () => {
  await mongoose.disconnect();
  if (memServer) await memServer.stop();
});

test('processMeetingAI marks FAILED without calling Groq when transcript is under 50 words', async () => {
  const host = await User.create({
    email: 'empty.guard@example.com',
    displayName: 'Guard Host',
    role: 'HOST',
  });
  const workspace = await Workspace.create({
    name: 'Guard Workspace',
    ownerId: host._id,
    memberIds: [{ userId: host._id, role: 'ADMIN' }],
  });
  const meeting = await Meeting.create({
    workspaceId: workspace._id,
    hostId: host._id,
    title: 'Short Meeting',
    status: 'LIVE',
  });

  let groqCalls = 0;
  const origProcess = aiService.processMeetingTranscript;
  aiService.processMeetingTranscript = async (...args) => {
    groqCalls += 1;
    return origProcess(...args);
  };

  try {
    const result = await meetingService.processMeetingAI(
      meeting._id.toString(),
      'Hello everyone, quick check-in, nothing else.',
      host._id.toString()
    );

    const summary = await AiSummary.findOne({ meetingId: meeting._id }).lean();
    assert.equal(groqCalls, 0, 'Groq should not be called for short/empty transcripts');
    assert.equal(summary.status, 'FAILED');
    assert.equal(
      summary.failureReason,
      'No transcript captured. Turn on captions and speak, or add notes.'
    );
    assert.equal(result.meeting.status, 'COMPLETED');
  } finally {
    aiService.processMeetingTranscript = origProcess;
  }
});
