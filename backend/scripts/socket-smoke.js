/* eslint-disable no-console */
const http = require('http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

// Ensure isolated test environment BEFORE loading any app modules
delete process.env.REDIS_URL;
delete process.env.JWT_ACCESS_SECRET;
delete process.env.JWT_REFRESH_SECRET;
process.env.NODE_ENV = 'development';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

const results = [];
function record(step, passed, detail = '') {
  const status = passed ? 'PASS' : 'FAIL';
  results.push({ step, passed, detail });
  console.log(`[${status}] ${step}${detail ? ` — ${detail}` : ''}`);
  if (!passed) {
    throw new Error(`Step failed: ${step}${detail ? ` (${detail})` : ''}`);
  }
}

function waitForEvent(socket, eventName, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);

    function handler(payload) {
      try {
        if (predicate(payload)) {
          clearTimeout(timer);
          socket.off(eventName, handler);
          resolve(payload);
        }
      } catch (err) {
        clearTimeout(timer);
        socket.off(eventName, handler);
        reject(err);
      }
    }

    socket.on(eventName, handler);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  let mongoServer;
  let httpServer;
  let ioServer;
  const socketsToClose = [];

  try {
    // 1. Start in-memory MongoDB
    mongoServer = await MongoMemoryServer.create();
    const memUri = mongoServer.getUri();
    process.env.MONGO_URI = memUri;
    record('Start mongodb-memory-server', Boolean(memUri), 'in-memory URI active');

    // Require app modules AFTER setting env vars (and without calling dotenv)
    const { connectDB } = require('../src/config/db');
    const redis = require('../src/config/redis');
    const app = require('../src/app');
    const registerMeetingSockets = require('../src/sockets/meeting.sockets');
    const authService = require('../src/services/auth.service');
    const User = require('../src/models/User');
    const Meeting = require('../src/models/Meeting');

    // 2. Connect DB & bootstrap server on a random free port
    await connectDB();
    redis.initRedis();

    httpServer = http.createServer(app);
    ioServer = new Server(httpServer, {
      cors: { origin: '*', methods: ['GET', 'POST'] },
    });
    registerMeetingSockets(ioServer);

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    record('Start app + Socket.IO server', port > 0, `listening on ${baseUrl}, REDIS_URL unset`);

    // Verify /health returns 200
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthBody = await healthRes.json();
    record(
      'Health endpoint check',
      healthRes.status === 200 && healthBody.services.database === 'connected' && healthBody.services.redis === 'disabled',
      `status=${healthRes.status}, db=${healthBody.services.database}, redis=${healthBody.services.redis}`
    );

    // 3. Create host, guest, and meeting in in-memory DB + generate access tokens
    const hostUser = await User.create({
      email: 'host.smoke@example.com',
      displayName: 'Host Smoke',
      role: 'HOST',
    });
    const guestUser = await User.create({
      email: 'guest.smoke@example.com',
      displayName: 'Guest Smoke',
      role: 'MEMBER',
    });
    const meeting = await Meeting.create({
      workspaceId: new mongoose.Types.ObjectId(),
      hostId: hostUser._id,
      title: 'Socket Smoke Test Meeting',
      status: 'LIVE',
    });

    const hostTokens = authService.generateTokens(hostUser._id);
    const guestTokens = authService.generateTokens(guestUser._id);
    const meetingId = meeting._id.toString();

    record(
      'Seed in-memory DB & generate dev JWTs',
      Boolean(hostTokens.accessToken && guestTokens.accessToken),
      `meetingId=${meetingId}`
    );

    // 4. Connect host and guest socket clients
    const connectClient = (token) =>
      new Promise((resolve, reject) => {
        const client = ioClient(baseUrl, {
          ...(token ? { auth: { token } } : {}),
          transports: ['websocket'],
          forceNew: true,
          reconnection: false,
        });
        socketsToClose.push(client);
        const t = setTimeout(() => reject(new Error('Socket connect timeout')), 4000);
        client.once('connect', () => {
          clearTimeout(t);
          resolve(client);
        });
        client.once('connect_error', (err) => {
          clearTimeout(t);
          reject(err);
        });
      });

    const hostSocket = await connectClient(hostTokens.accessToken);
    const guestSocket = await connectClient(null);
    record('Connect host (with token) & guest (without token) socket clients', hostSocket.connected && guestSocket.connected);

    // 5. Host join-meeting
    hostSocket.emit('join-meeting', {
      meetingId,
      userId: hostUser._id.toString(),
      name: hostUser.displayName,
    });
    await sleep(100);
    record('Host join-meeting', true);

    // 6. Guest request-join -> Host receives waiting-list-update
    const waitingPromise = waitForEvent(
      hostSocket,
      'waiting-list-update',
      (list) => Array.isArray(list) && list.some((p) => p.socketId === guestSocket.id)
    );
    guestSocket.emit('request-join', {
      meetingId,
      userId: guestUser._id.toString(),
      name: guestUser.displayName,
    });
    const waitingList = await waitingPromise;
    record('Guest request-join', waitingList.length === 1, `waitingList length=${waitingList.length}`);

    // 6b. Guest attempting host-only approve-participant or mute-all must be refused
    const guestApproveAck = await new Promise((resolve) => {
      guestSocket.emit('approve-participant', { meetingId, socketId: guestSocket.id }, resolve);
    });
    const guestMuteAck = await new Promise((resolve) => {
      guestSocket.emit('mute-all', { meetingId }, resolve);
    });
    record(
      'Guest host-only actions refused (approve-participant & mute-all)',
      guestApproveAck.ok === false && guestMuteAck.ok === false
    );

    // 7. Host approve-participant -> Guest receives join-approved & waiting room emptied
    const approvedPromise = waitForEvent(guestSocket, 'join-approved');
    const emptyWaitingPromise = waitForEvent(
      hostSocket,
      'waiting-list-update',
      (list) => Array.isArray(list) && list.length === 0
    );
    hostSocket.emit('approve-participant', {
      meetingId,
      socketId: guestSocket.id,
    });
    await Promise.all([approvedPromise, emptyWaitingPromise]);

    // Guest joins meeting room after approval
    const guestJoinedHostNotice = waitForEvent(
      hostSocket,
      'user-connected',
      (p) => p.userId === guestUser._id.toString() && p.socketId === guestSocket.id
    );
    guestSocket.emit('join-meeting', {
      meetingId,
      userId: guestUser._id.toString(),
      name: guestUser.displayName,
    });
    await guestJoinedHostNotice;
    record('Host approve-participant & guest join', true);

    // 8. Both send-message & confirm other side receives it
    const guestRecvPromise = waitForEvent(
      guestSocket,
      'receive-message',
      (msg) => msg.message === 'Hello from host' && msg.senderName === hostUser.displayName
    );
    hostSocket.emit('send-message', {
      meetingId,
      message: 'Hello from host',
      senderName: hostUser.displayName,
    });
    await guestRecvPromise;

    const hostRecvPromise = waitForEvent(
      hostSocket,
      'receive-message',
      (msg) => msg.message === 'Hello from guest' && msg.senderName === guestUser.displayName
    );
    guestSocket.emit('send-message', {
      meetingId,
      message: 'Hello from guest',
      senderName: guestUser.displayName,
    });
    await hostRecvPromise;
    record('Bidirectional send-message / receive-message', true);

    // 9. Disconnect guest -> confirm disconnect cleanup runs exactly once (no duplicate broadcasts)
    let disconnectBroadcastCount = 0;
    const oldGuestSocketId = guestSocket.id;
    const onUserDisconnected = (payload) => {
      if (payload.userId === guestUser._id.toString() && payload.socketId === oldGuestSocketId) {
        disconnectBroadcastCount += 1;
      }
    };
    hostSocket.on('user-disconnected', onUserDisconnected);
    guestSocket.disconnect();
    await sleep(300);
    hostSocket.off('user-disconnected', onUserDisconnected);

    record(
      'Guest disconnect triggers single user-disconnected broadcast',
      disconnectBroadcastCount === 1,
      `broadcast count=${disconnectBroadcastCount}`
    );

    // Also verify waitingRooms cleanup on disconnect runs exactly once
    const waitingGuest = await connectClient(null);
    const waitingListAdded = waitForEvent(
      hostSocket,
      'waiting-list-update',
      (list) => Array.isArray(list) && list.some((p) => p.socketId === waitingGuest.id)
    );
    waitingGuest.emit('request-join', {
      meetingId,
      userId: guestUser._id.toString(),
      name: guestUser.displayName,
    });
    await waitingListAdded;

    let waitingCleanupCount = 0;
    const onWaitingUpdate = (list) => {
      if (Array.isArray(list) && !list.some((p) => p.socketId === waitingGuest.id)) {
        waitingCleanupCount += 1;
      }
    };
    hostSocket.on('waiting-list-update', onWaitingUpdate);
    waitingGuest.disconnect();
    await sleep(300);
    hostSocket.off('waiting-list-update', onWaitingUpdate);

    record(
      'Waiting room disconnect cleanup runs once',
      waitingCleanupCount === 1,
      `cleanup broadcast count=${waitingCleanupCount}`
    );

    // 10. Reconnect guest and confirm rejoin works
    const rejoinedGuest = await connectClient(null);
    const rejoinNotice = waitForEvent(
      hostSocket,
      'user-connected',
      (p) => p.userId === guestUser._id.toString() && p.socketId === rejoinedGuest.id
    );
    rejoinedGuest.emit('join-meeting', {
      meetingId,
      userId: guestUser._id.toString(),
      name: guestUser.displayName,
    });
    await rejoinNotice;

    const rejoinMsgPromise = waitForEvent(
      hostSocket,
      'receive-message',
      (msg) => msg.message === 'Rejoined successfully' && msg.senderName === guestUser.displayName
    );
    rejoinedGuest.emit('send-message', {
      meetingId,
      message: 'Rejoined successfully',
      senderName: guestUser.displayName,
    });
    await rejoinMsgPromise;
    record('Guest reconnect & rejoin works', true);

    // 11. Force-disconnect and reconnect guest socket with a refreshed token using frontend rejoin logic
    const refreshedGuestTokens = authService.generateTokens(guestUser._id);
    let duplicateJoinBroadcasts = 0;
    const onDuplicateJoin = (p) => {
      if (p.userId === guestUser._id.toString()) duplicateJoinBroadcasts += 1;
    };
    hostSocket.on('user-connected', onDuplicateJoin);

    rejoinedGuest.disconnect();
    await sleep(100);
    rejoinedGuest.auth = { token: refreshedGuestTokens.accessToken };
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Rejoin connect timeout')), 4000);
      rejoinedGuest.once('connect', () => {
        clearTimeout(t);
        rejoinedGuest.emit('join-meeting', {
          meetingId,
          userId: guestUser._id.toString(),
          name: guestUser.displayName,
          rejoin: true,
        });
        resolve();
      });
      rejoinedGuest.connect();
    });
    await sleep(150);
    hostSocket.off('user-connected', onDuplicateJoin);
    record(
      'Token-refresh reconnect rejoins room without duplicate user-connected',
      duplicateJoinBroadcasts === 0,
      `duplicateJoinBroadcasts=${duplicateJoinBroadcasts}`
    );

    let hostMsgCount = 0;
    let guestMsgCount = 0;
    const onHostRecv = (m) => {
      if (m.message === 'After refresh from guest') hostMsgCount += 1;
    };
    const onGuestRecv = (m) => {
      if (m.message === 'After refresh from host') guestMsgCount += 1;
    };
    hostSocket.on('receive-message', onHostRecv);
    rejoinedGuest.on('receive-message', onGuestRecv);

    rejoinedGuest.emit('send-message', {
      meetingId,
      message: 'After refresh from guest',
      senderName: guestUser.displayName,
    });
    hostSocket.emit('send-message', {
      meetingId,
      message: 'After refresh from host',
      senderName: hostUser.displayName,
    });
    await sleep(200);
    hostSocket.off('receive-message', onHostRecv);
    rejoinedGuest.off('receive-message', onGuestRecv);
    record(
      'Bidirectional messaging after token-refresh reconnect (1 broadcast each)',
      hostMsgCount === 1 && guestMsgCount === 1,
      `hostMsgCount=${hostMsgCount}, guestMsgCount=${guestMsgCount}`
    );

    console.log(`\nALL ${results.length} SMOKE TEST STEPS PASSED.`);
  } finally {
    for (const s of socketsToClose) {
      try {
        if (s && s.connected) s.disconnect();
      } catch (_) {}
    }
    if (ioServer) {
      await new Promise((resolve) => ioServer.close(() => resolve()));
    } else if (httpServer) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    if (mongoServer) {
      await mongoServer.stop();
    }
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nSMOKE TEST FAILED:', err.message);
    process.exit(1);
  });
