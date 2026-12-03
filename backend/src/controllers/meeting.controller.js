const meetingService = require('../services/meeting.service');
const { sendSuccess } = require('../utils/response');
const { AccessToken } = require('livekit-server-sdk');

const createMeeting = async (req, res, next) => {
  try {
    const meeting = await meetingService.createMeeting(req.body, req.user.id);
    return sendSuccess(res, 201, 'Meeting created successfully', meeting);
  } catch (error) {
    next(error);
  }
};

const getMeetings = async (req, res, next) => {
  try {
    const { workspaceId } = req.query;
    if (!workspaceId) {
      return res.status(400).json({ success: false, message: 'workspaceId query param is required' });
    }
    const meetings = await meetingService.getMeetingsByWorkspace(workspaceId, req.user.id);
    return sendSuccess(res, 200, 'Meetings retrieved successfully', meetings);
  } catch (error) {
    next(error);
  }
};

const getMeeting = async (req, res, next) => {
  try {
    const meeting = await meetingService.getMeetingById(req.params.id, req.user ? req.user.id : null);
    return sendSuccess(res, 200, 'Meeting retrieved successfully', meeting);
  } catch (error) {
    next(error);
  }
};

const updateMeeting = async (req, res, next) => {
  try {
    const meeting = await meetingService.updateMeeting(req.params.id, req.body, req.user.id);
    return sendSuccess(res, 200, 'Meeting updated successfully', meeting);
  } catch (error) {
    next(error);
  }
};

const deleteMeeting = async (req, res, next) => {
  try {
    await meetingService.deleteMeeting(req.params.id, req.user.id);
    return sendSuccess(res, 200, 'Meeting deleted successfully');
  } catch (error) {
    next(error);
  }
};

const joinMeeting = async (req, res, next) => {
  try {
    if (!req.user) {
      const meeting = await meetingService.getMeetingById(req.params.id, null);
      if (meeting.status === 'COMPLETED' || meeting.status === 'CANCELLED') {
        return res.status(400).json({ success: false, message: `Cannot join a meeting that is ${meeting.status.toLowerCase()}` });
      }
      return sendSuccess(res, 200, 'Guest join info retrieved', meeting);
    }
    const meeting = await meetingService.joinMeeting(req.params.id, req.user.id);
    return sendSuccess(res, 200, 'Joined meeting successfully', meeting);
  } catch (error) {
    next(error);
  }
};

const leaveMeeting = async (req, res, next) => {
  try {
    await meetingService.leaveMeeting(req.params.id, req.user.id);
    return sendSuccess(res, 200, 'Left meeting successfully');
  } catch (error) {
    next(error);
  }
};

const processMeetingAI = async (req, res, next) => {
  try {
    const transcript = typeof req.body?.transcript === 'string' ? req.body.transcript : '';
    const result = await meetingService.processMeetingAI(req.params.id, transcript, req.user.id);
    return sendSuccess(res, 200, 'Meeting processed successfully with AI', result);
  } catch (error) {
    next(error);
  }
};

const getSummary = async (req, res, next) => {
  try {
    const summary = await meetingService.getMeetingSummary(req.params.id);
    return sendSuccess(res, 200, 'Meeting summary retrieved successfully', summary);
  } catch (error) {
    next(error);
  }
};

const updateSummary = async (req, res, next) => {
  try {
    const meeting = await meetingService.updateMeetingSummary(req.params.id, req.body, req.user.id);
    return sendSuccess(res, 200, 'Meeting summary updated successfully', meeting);
  } catch (error) {
    next(error);
  }
};

const generateToken = async (req, res, next) => {
  try {
    const { id } = req.params;
    const participantName = req.user?.name || req.user?.displayName || req.user?.email?.split('@')[0] || req.query?.name || 'Guest';
    const participantId = req.user?.id || `guest_${Math.floor(Math.random() * 100000)}`;

    if (req.user) {
      await meetingService.joinMeeting(id, req.user.id);
    } else {
      const meeting = await meetingService.getMeetingById(id, null);
      if (meeting.status === 'COMPLETED' || meeting.status === 'CANCELLED') {
        return res.status(400).json({ success: false, message: `Cannot join a meeting that is ${meeting.status.toLowerCase()}` });
      }
    }

    if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET) {
      return res.status(500).json({ success: false, message: 'LiveKit credentials not configured on server' });
    }

    const at = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      {
        identity: participantId,
        name: participantName,
      }
    );

        at.addGrant({ 
      roomJoin: true, 
      room: id, 
      canPublish: true, 
      canSubscribe: true 
    });

        const token = await at.toJwt();
    return sendSuccess(res, 200, 'LiveKit token generated', { token });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createMeeting,
  getMeetings,
  getMeeting,
  updateMeeting,
  deleteMeeting,
  joinMeeting,
  leaveMeeting,
  processMeetingAI,
  getSummary,
  updateSummary,
  generateToken
};
