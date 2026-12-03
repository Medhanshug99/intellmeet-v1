const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'development';
process.env.JWT_ACCESS_SECRET = 'test_only_access_secret_32_chars_min';
process.env.JWT_REFRESH_SECRET = 'test_only_refresh_secret_32_chars_min';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

let memServer;
let httpServer;
let ioServer;
let baseUrl;
let socketBaseUrl;

let hostUser;
let memberUser;
let outsiderUser;
let adminUser;

let hostToken;
let memberToken;
let outsiderToken;
let adminToken;

let workspace;
let meeting;
let task;

test.before(async () => {
  memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  await connectDB();

  const User = require('../src/models/User');
  const Workspace = require('../src/models/Workspace');
  const Meeting = require('../src/models/Meeting');
  const Task = require('../src/models/Task');
  const authService = require('../src/services/auth.service');
  const registerMeetingSockets = require('../src/sockets/meeting.sockets');
  const app = require('../src/app');

  hostUser = await User.create({ email: 'host.rbac@example.com', displayName: 'Host', role: 'MEMBER' });
  memberUser = await User.create({ email: 'member.rbac@example.com', displayName: 'Member', role: 'MEMBER' });
  outsiderUser = await User.create({ email: 'outsider.rbac@example.com', displayName: 'Outsider', role: 'PRO' });
  adminUser = await User.create({ email: 'admin.rbac@example.com', displayName: 'Admin', role: 'ADMIN' });

  hostToken = authService.generateTokens(hostUser._id).accessToken;
  memberToken = authService.generateTokens(memberUser._id).accessToken;
  outsiderToken = authService.generateTokens(outsiderUser._id).accessToken;
  adminToken = authService.generateTokens(adminUser._id).accessToken;

  workspace = await Workspace.create({
    name: 'RBAC Test Workspace',
    ownerId: hostUser._id,
    memberIds: [
      { userId: hostUser._id, role: 'ADMIN' },
      { userId: memberUser._id, role: 'MEMBER' },
    ],
  });

  meeting = await Meeting.create({
    workspaceId: workspace._id,
    hostId: hostUser._id,
    title: 'RBAC Test Meeting',
    status: 'LIVE',
  });

  task = await Task.create({
    workspaceId: workspace._id,
    meetingId: meeting._id,
    title: 'RBAC Test Task',
    status: 'TODO',
  });

  httpServer = http.createServer(app);
  ioServer = new Server(httpServer, { cors: { origin: '*', methods: ['GET', 'POST'] } });
  registerMeetingSockets(ioServer);

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  socketBaseUrl = `http://127.0.0.1:${port}`;
  baseUrl = `${socketBaseUrl}/api/v1`;
});

test.after(async () => {
  if (ioServer) {
    await new Promise((resolve) => ioServer.close(() => resolve()));
  } else if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await mongoose.disconnect();
  if (memServer) await memServer.stop();
});

test('Workspace routes: 401 unauth, 403 non-member, 200 member, 200 ADMIN override', async () => {
  const unauth = await fetch(`${baseUrl}/workspaces/${workspace._id}`);
  assert.equal(unauth.status, 401);

  const nonMember = await fetch(`${baseUrl}/workspaces/${workspace._id}/analytics`, {
    headers: { Authorization: `Bearer ${outsiderToken}` },
  });
  assert.equal(nonMember.status, 403);

  const memberOk = await fetch(`${baseUrl}/workspaces/${workspace._id}`, {
    headers: { Authorization: `Bearer ${memberToken}` },
  });
  assert.equal(memberOk.status, 200);

  const adminOk = await fetch(`${baseUrl}/workspaces/${workspace._id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminOk.status, 200);
});

test('Meeting mutations: 401 unauth, 403 non-host member, 200 host, 200 ADMIN override', async () => {
  const unauthPatch = await fetch(`${baseUrl}/meetings/${meeting._id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Blocked' }),
  });
  assert.equal(unauthPatch.status, 401);

  const nonHostPatch = await fetch(`${baseUrl}/meetings/${meeting._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${memberToken}`,
    },
    body: JSON.stringify({ title: 'Blocked by RBAC' }),
  });
  assert.equal(nonHostPatch.status, 403);

  const hostPatch = await fetch(`${baseUrl}/meetings/${meeting._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ title: 'Updated by Host' }),
  });
  assert.equal(hostPatch.status, 200);

  const adminPatch = await fetch(`${baseUrl}/meetings/${meeting._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ title: 'Updated by Admin' }),
  });
  assert.equal(adminPatch.status, 200);
});

test('Task routes: 401 unauth, 403 non-member (PRO tier treated as MEMBER), 200 member, 200 ADMIN', async () => {
  const unauth = await fetch(`${baseUrl}/tasks?workspaceId=${workspace._id}`);
  assert.equal(unauth.status, 401);

  const nonMember = await fetch(`${baseUrl}/tasks/${task._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${outsiderToken}`,
    },
    body: JSON.stringify({ title: 'Blocked' }),
  });
  assert.equal(nonMember.status, 403);

  const memberOk = await fetch(`${baseUrl}/tasks/${task._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${memberToken}`,
    },
    body: JSON.stringify({ title: 'Updated by Member' }),
  });
  assert.equal(memberOk.status, 200);

  const adminOk = await fetch(`${baseUrl}/tasks/${task._id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ title: 'Updated by Admin' }),
  });
  assert.equal(adminOk.status, 200);
});

test('User and Payment routes require authentication (401 without token)', async () => {
  const userUnauth = await fetch(`${baseUrl}/users/me`);
  assert.equal(userUnauth.status, 401);

  const userOk = await fetch(`${baseUrl}/users/me`, {
    headers: { Authorization: `Bearer ${memberToken}` },
  });
  assert.equal(userOk.status, 200);

  const payUnauth = await fetch(`${baseUrl}/payments/create-order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: 'pro_monthly' }),
  });
  assert.equal(payUnauth.status, 401);
});

test('Guest join-by-link flow works without token and for non-member users', async () => {
  const viewGuest = await fetch(`${baseUrl}/meetings/${meeting._id}`);
  assert.equal(viewGuest.status, 200);

  const joinGuest = await fetch(`${baseUrl}/meetings/${meeting._id}/join`, {
    method: 'POST',
  });
  assert.equal(joinGuest.status, 200);

  const joinOutsider = await fetch(`${baseUrl}/meetings/${meeting._id}/join`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${outsiderToken}` },
  });
  assert.equal(joinOutsider.status, 200);
});

test('Socket host-only actions refuse non-host and tokenless guests, allow host', async () => {
  const connect = (token) =>
    new Promise((resolve, reject) => {
      const c = ioClient(socketBaseUrl, {
        ...(token ? { auth: { token } } : {}),
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
      });
      c.once('connect', () => resolve(c));
      c.once('connect_error', reject);
    });

  const hostSock = await connect(hostToken);
  const memberSock = await connect(memberToken);
  const guestSock = await connect(null);

  try {
    const meetingId = meeting._id.toString();
    hostSock.emit('join-meeting', { meetingId, userId: hostUser._id.toString(), name: 'Host' });
    memberSock.emit('join-meeting', { meetingId, userId: memberUser._id.toString(), name: 'Member' });

    let muteAllBroadcasts = 0;
    hostSock.on('mute-all', () => {
      muteAllBroadcasts += 1;
    });
    memberSock.on('mute-all', () => {
      muteAllBroadcasts += 1;
    });

    // Non-host authenticated member tries mute-all -> refused
    const memberAck = await new Promise((resolve) => {
      memberSock.emit('mute-all', { meetingId }, resolve);
    });
    assert.equal(memberAck.ok, false);
    assert.match(memberAck.message, /Forbidden/i);

    // Tokenless guest tries approve-participant -> refused
    const guestAck = await new Promise((resolve) => {
      guestSock.emit('approve-participant', { meetingId, socketId: memberSock.id }, resolve);
    });
    assert.equal(guestAck.ok, false);
    assert.match(guestAck.message, /Forbidden/i);

    assert.equal(muteAllBroadcasts, 0);

    // Real host emits mute-all -> allowed and broadcast received by member
    const hostAck = await new Promise((resolve) => {
      hostSock.emit('mute-all', { meetingId }, resolve);
    });
    assert.equal(hostAck.ok, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(muteAllBroadcasts, 1);
  } finally {
    hostSock.disconnect();
    memberSock.disconnect();
    guestSock.disconnect();
  }
});
