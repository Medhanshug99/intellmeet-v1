const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const Meeting = require('../models/Meeting');
const { getAccessSecret } = require('../services/auth.service');
const { ROLES, normalizeAccessRole } = require('../config/roles');

const waitingRooms = {}; // { meetingId: [{ socketId, userId, name }, ...] }
let _io = null;

async function isMeetingHostOrAdmin(socket, meetingId) {
  if (!socket.userId) return false;
  if (normalizeAccessRole(socket.user?.role) === ROLES.ADMIN) return true;
  if (!meetingId || !mongoose.Types.ObjectId.isValid(meetingId)) return false;

  const meeting = await Meeting.findById(meetingId).select('hostId').lean();
  if (!meeting) return false;
  return meeting.hostId.toString() === socket.userId;
}

function rejectHostAction(socket, action, ack) {
  const payload = {
    action,
    message: 'Forbidden: only the meeting host or an admin can perform this action',
  };
  socket.emit('socket-error', payload);
  if (typeof ack === 'function') {
    ack({ ok: false, ...payload });
  }
}

const registerMeetingSockets = (io) => {
  _io = io;

  // Verify JWT from handshake auth when provided; allow tokenless guests for admission flow only.
  io.use(async (socket, next) => {
    try {
      const authHeader = socket.handshake.headers?.authorization;
      const bearerToken =
        authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
      const token = socket.handshake.auth?.token || bearerToken;

      if (!token) {
        socket.user = null;
        socket.userId = null;
        return next();
      }

      const decoded = jwt.verify(token, getAccessSecret());
      const dbUser = await User.findById(decoded.id).select('_id role displayName name').lean();
      if (!dbUser) {
        return next(new Error('Unauthorized: user not found'));
      }

      socket.user = dbUser;
      socket.userId = dbUser._id.toString();
      return next();
    } catch (err) {
      return next(new Error('Unauthorized: invalid socket token'));
    }
  });

  io.on('connection', (socket) => {
    console.log(`User connected to socket: ${socket.id}`);

    socket.on('join-meeting', ({ meetingId, userId, name, rejoin = false }) => {
      const resolvedUserId = socket.userId || userId || `guest_${socket.id}`;
      socket.join(meetingId);
      socket.currentMeetingId = meetingId;
      socket.currentUserId = resolvedUserId;
      socket.currentUserName = name;
      console.log(`User ${resolvedUserId} (${name}) ${rejoin ? 'rejoined' : 'joined'} meeting ${meetingId}`);

      if (!rejoin) {
        socket.to(meetingId).emit('user-connected', { userId: resolvedUserId, socketId: socket.id, name });
      }
    });

    socket.on('host-joined', async ({ meetingId }, ack) => {
      if (!(await isMeetingHostOrAdmin(socket, meetingId))) {
        return rejectHostAction(socket, 'host-joined', ack);
      }
      socket.join(meetingId);
      if (waitingRooms[meetingId]) {
        socket.emit('waiting-list-update', waitingRooms[meetingId]);
      }
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('request-join', ({ meetingId, userId, name }) => {
      const resolvedUserId = socket.userId || userId || `guest_${socket.id}`;
      socket.join(meetingId); // Join socket room to receive updates
      if (!waitingRooms[meetingId]) waitingRooms[meetingId] = [];
      const participant = { socketId: socket.id, userId: resolvedUserId, name };
      waitingRooms[meetingId].push(participant);

      io.to(meetingId).emit('waiting-list-update', waitingRooms[meetingId]);
    });

    socket.on('approve-participant', async ({ meetingId, socketId }, ack) => {
      if (!(await isMeetingHostOrAdmin(socket, meetingId))) {
        return rejectHostAction(socket, 'approve-participant', ack);
      }
      if (waitingRooms[meetingId]) {
        waitingRooms[meetingId] = waitingRooms[meetingId].filter(p => p.socketId !== socketId);
        io.to(meetingId).emit('waiting-list-update', waitingRooms[meetingId]);
      }
      io.to(socketId).emit('join-approved');
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('reject-participant', async ({ meetingId, socketId }, ack) => {
      if (!(await isMeetingHostOrAdmin(socket, meetingId))) {
        return rejectHostAction(socket, 'reject-participant', ack);
      }
      if (waitingRooms[meetingId]) {
        waitingRooms[meetingId] = waitingRooms[meetingId].filter(p => p.socketId !== socketId);
        io.to(meetingId).emit('waiting-list-update', waitingRooms[meetingId]);
      }
      io.to(socketId).emit('join-rejected');
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('disconnect', () => {
      if (socket.currentMeetingId && socket.currentUserId) {
        console.log(`User ${socket.currentUserId} disconnected from meeting ${socket.currentMeetingId}`);
        socket.to(socket.currentMeetingId).emit('user-disconnected', {
          userId: socket.currentUserId,
          socketId: socket.id
        });
      }

      // Clean up waiting rooms on disconnect
      for (const meetingId in waitingRooms) {
        const initialLen = waitingRooms[meetingId].length;
        waitingRooms[meetingId] = waitingRooms[meetingId].filter(p => p.socketId !== socket.id);
        if (waitingRooms[meetingId].length !== initialLen) {
          io.to(meetingId).emit('waiting-list-update', waitingRooms[meetingId]);
        }
      }
    });

    socket.on('send-message', ({ meetingId, message, senderName }) => {
      io.to(meetingId).emit('receive-message', { message, senderName, timestamp: new Date() });
    });

    socket.on('send-transcript', ({ meetingId, text, senderName, timestamp }) => {
      io.to(meetingId).emit('receive-transcript', { text, senderName, timestamp });
    });

    socket.on('mute-all', async ({ meetingId }, ack) => {
      if (!(await isMeetingHostOrAdmin(socket, meetingId))) {
        return rejectHostAction(socket, 'mute-all', ack);
      }
      socket.to(meetingId).emit('mute-all');
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('ask-bot', async ({ meetingId, question, context }) => {
      const { askInMeetingBot } = require('../services/ai.service');
      try {
        const responseText = await askInMeetingBot(question, context);
        io.to(meetingId).emit('receive-message', {
          message: responseText,
          senderName: '🤖 IntellBot',
          timestamp: new Date()
        });
      } catch (err) {
        console.error('Bot failed:', err);
      }
    });
  });
};

registerMeetingSockets.getIO = () => _io;
registerMeetingSockets.emitSummaryStatus = (meetingId, payload) => {
  if (_io && meetingId) {
    _io.to(String(meetingId)).emit('summary-status', {
      meetingId: String(meetingId),
      ...payload,
    });
  }
};

module.exports = registerMeetingSockets;
