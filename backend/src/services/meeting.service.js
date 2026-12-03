const Meeting = require('../models/Meeting');
const Workspace = require('../models/Workspace');
const User = require('../models/User');
const AiSummary = require('../models/AiSummary');
const Task = require('../models/Task');
const { AppError } = require('../middlewares/error.middleware');
const aiService = require('./ai.service');
const { emitSummaryStatus } = require('../sockets/meeting.sockets');

const isWorkspaceMember = (workspace, userId) => {
  const id = userId.toString();
  return workspace.memberIds.some((m) => m.userId.toString() === id);
};

const isHost = (meeting, userId) => meeting.hostId.toString() === userId.toString();

const isAdmin = async (userId) => {
  const user = await User.findById(userId).select('role');
  return user && user.role === 'ADMIN';
};

const createMeeting = async (meetingData, userId) => {
  const workspace = await Workspace.findById(meetingData.workspace);

  if (!workspace || !isWorkspaceMember(workspace, userId)) {
    throw new AppError('Invalid workspace or unauthorized', 403);
  }

  const meeting = await Meeting.create({
    title: meetingData.title,
    description: meetingData.description,
    workspaceId: meetingData.workspace,
    hostId: userId,
    participantIds: [userId],
    scheduledAt: meetingData.scheduledStartTime ? new Date(meetingData.scheduledStartTime) : undefined,
    status: 'SCHEDULED',
  });

  return meeting;
};

const getMeetingsByWorkspace = async (workspaceId, userId) => {
  const workspace = await Workspace.findById(workspaceId);

  if (!workspace || !isWorkspaceMember(workspace, userId)) {
    throw new AppError('Invalid workspace or unauthorized', 403);
  }

  const meetings = await Meeting.find({ workspaceId })
    .populate('hostId', 'id displayName')
    .sort({ createdAt: -1 });
  return meetings;
};

const getMeetingById = async (meetingId, userId) => {
  const meeting = await Meeting.findById(meetingId)
    .populate('hostId', 'id displayName')
    .populate('participantIds', 'id displayName avatarUrl');

  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  // Removed workspace membership check so external guests can view meeting details
  const workspace = await Workspace.findById(meeting.workspaceId);
  if (!workspace) {
    throw new AppError('Workspace not found', 404);
  }

  const aiSummary = await AiSummary.findOne({ meetingId }).select(
    'status failureReason chunkCount attempts processingMs model transcript overview keyDecisions blockers openQuestions followUps sentiment publishedAt updatedAt'
  );
  const tasks = await Task.find({ meetingId })
    .populate('assigneeId', 'displayName name')
    .select('title status priority ownerName assigneeId source createdAt');

  const meetingObj = meeting.toObject();
  meetingObj.aiSummary = aiSummary ? aiSummary.toObject() : null;
  meetingObj.tasks = tasks;
  return meetingObj;
};

const getMeetingSummary = async (meetingId) => {
  const meeting = await Meeting.findById(meetingId).select('_id');
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  const summary = await AiSummary.findOne({ meetingId }).select(
    'meetingId status failureReason chunkCount attempts processingMs model transcript overview keyDecisions blockers openQuestions followUps sentiment publishedAt updatedAt'
  );
  const tasks = await Task.find({ meetingId })
    .populate('assigneeId', 'displayName name')
    .select('title status priority ownerName assigneeId source createdAt');

  if (!summary) {
    return {
      meetingId,
      status: 'PENDING',
      failureReason: null,
      chunkCount: null,
      transcript: null,
      tasks,
    };
  }

  return {
    ...summary.toObject(),
    tasks,
  };
};

const updateMeeting = async (meetingId, updateData, userId) => {
  const meeting = await Meeting.findById(meetingId);
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (!isHost(meeting, userId) && !(await isAdmin(userId))) {
    throw new AppError('Only the host or an admin can update the meeting', 403);
  }

  const allowed = ['title', 'description', 'status', 'scheduledAt', 'startedAt', 'endedAt', 'recordingUrl'];
  const mongoData = {};
  for (const key of allowed) {
    if (updateData[key] !== undefined) {
      mongoData[key] = ['scheduledAt', 'startedAt', 'endedAt'].includes(key)
        ? new Date(updateData[key])
        : updateData[key];
    }
  }
  
  if (updateData.scheduledStartTime !== undefined) mongoData.scheduledAt = new Date(updateData.scheduledStartTime);
  if (updateData.actualStartTime !== undefined) mongoData.startedAt = new Date(updateData.actualStartTime);
  if (updateData.actualEndTime !== undefined) mongoData.endedAt = new Date(updateData.actualEndTime);

  const updatedMeeting = await Meeting.findByIdAndUpdate(meetingId, mongoData, { new: true });
  return updatedMeeting;
};

const deleteMeeting = async (meetingId, userId) => {
  const meeting = await Meeting.findById(meetingId);
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (!isHost(meeting, userId) && !(await isAdmin(userId))) {
    throw new AppError('Only the host or an admin can delete the meeting', 403);
  }

  await Meeting.findByIdAndDelete(meetingId);
  return null;
};

const joinMeeting = async (meetingId, userId) => {
  const meeting = await Meeting.findById(meetingId);

  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (meeting.status === 'COMPLETED' || meeting.status === 'CANCELLED') {
    throw new AppError(`Cannot join a meeting that is ${meeting.status.toLowerCase()}`, 400);
  }

  // Removed workspace membership check so external guests can join after host approval
  const workspace = await Workspace.findById(meeting.workspaceId);

  if (!workspace) {
    throw new AppError('Workspace not found', 404);
  }

  const alreadyJoined = meeting.participantIds.some(p => p.toString() === userId.toString());

  if (!alreadyJoined && meeting.participantIds.length >= 50) {
    throw new AppError('Meeting is at full capacity', 403);
  }

  if (!alreadyJoined) {
    meeting.participantIds.push(userId);
  }

  if (isHost(meeting, userId) && meeting.status === 'SCHEDULED') {
    meeting.status = 'LIVE';
    meeting.startedAt = new Date();
  }

  await meeting.save();
  return meeting;
};

const leaveMeeting = async (meetingId, userId) => {
  const meeting = await Meeting.findById(meetingId);
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (isHost(meeting, userId)) {
    throw new AppError('Host cannot leave their own meeting. End or delete it instead.', 400);
  }

  meeting.participantIds = meeting.participantIds.filter(p => p.toString() !== userId.toString());
  await meeting.save();
  return null;
};

let summaryQueue = null;
const SUMMARY_JOB_OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
};

if (process.env.REDIS_URL) {
  const { Queue } = require('bullmq');
  const { getRedisConnection } = require('../config/redis');
  const connection = getRedisConnection();
  if (connection) {
    summaryQueue = new Queue('summaryQueue', {
      connection,
      defaultJobOptions: SUMMARY_JOB_OPTIONS,
    });
  }
}

const NO_REDIS_MAX_ATTEMPTS = 3;
const MIN_TRANSCRIPT_WORDS = 50;
const EMPTY_TRANSCRIPT_REASON = 'No transcript captured. Turn on captions and speak, or add notes.';

function countWords(text) {
  if (!text || typeof text !== 'string') return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

async function runSummaryWithoutRedis(meeting, transcript) {
  const meetingId = meeting._id;
  const startMs = Date.now();

  for (let attempt = 1; attempt <= NO_REDIS_MAX_ATTEMPTS; attempt += 1) {
    try {
      await AiSummary.findOneAndUpdate(
        { meetingId },
        {
          meetingId,
          status: 'PROCESSING',
          attempts: attempt,
          failureReason: null,
        },
        { upsert: true, new: true }
      );

      const aiResult = await aiService.processMeetingTranscript(transcript);
      const processingMs = Date.now() - startMs;

      await AiSummary.findOneAndUpdate(
        { meetingId },
        {
          meetingId,
          status: 'DRAFT',
          failureReason: null,
          attempts: attempt,
          processingMs,
          chunkCount: aiResult.chunkCount || 1,
          model: aiResult.model || aiService.GROQ_MODEL,
          overview: aiResult.overview,
          keyDecisions: aiResult.keyDecisions,
          blockers: aiResult.blockers,
          openQuestions: aiResult.openQuestions,
          followUps: aiResult.followUps,
          sentiment: aiResult.sentiment,
        },
        { upsert: true, new: true }
      );

      for (const taskData of (aiResult.tasks || [])) {
        await Task.create({
          title: taskData.content || taskData.title,
          meetingId: meeting._id,
          workspaceId: meeting.workspaceId,
          status: 'TODO',
          source: 'AI',
          ownerName: taskData.ownerName || 'Unassigned',
          priority: ['HIGH', 'MEDIUM', 'LOW'].includes(taskData.priority) ? taskData.priority : 'MEDIUM',
        });
      }

      emitSummaryStatus(meetingId, {
        status: 'DRAFT',
        chunkCount: aiResult.chunkCount || 1,
        processingMs,
        model: aiResult.model || aiService.GROQ_MODEL,
      });
      return { status: 'DRAFT', attempts: attempt, processingMs };
    } catch (err) {
      const classified = aiService.classifyError(err);
      const isFinalAttempt = !classified.retryable || attempt >= NO_REDIS_MAX_ATTEMPTS;

      if (isFinalAttempt) {
        const failureReason = aiService.sanitizeFailureReason(err);
        const processingMs = Date.now() - startMs;
        console.error(
          `[NoRedisAI] Meeting ${meetingId} failed permanently on attempt ${attempt}/${NO_REDIS_MAX_ATTEMPTS}: ${failureReason}`
        );

        await AiSummary.findOneAndUpdate(
          { meetingId },
          {
            meetingId,
            status: 'FAILED',
            failureReason,
            attempts: attempt,
            processingMs,
          },
          { upsert: true, new: true }
        );

        emitSummaryStatus(meetingId, {
          status: 'FAILED',
          failureReason,
          attempts: attempt,
          processingMs,
        });
        return { status: 'FAILED', attempts: attempt, failureReason, processingMs };
      }

      const backoffMs = Math.pow(2, attempt - 1) * 1000;
      const waitMs = classified.retryAfterMs != null ? Math.max(classified.retryAfterMs, 0) : backoffMs;
      console.warn(
        `[NoRedisAI] Attempt ${attempt}/${NO_REDIS_MAX_ATTEMPTS} failed (${classified.reason}); retrying in ${waitMs}ms...`
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

const processMeetingAI = async (meetingId, transcript, userId) => {
  const meeting = await Meeting.findById(meetingId);
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (!isHost(meeting, userId) && !(await isAdmin(userId))) {
    throw new AppError('Only the host or an admin can trigger AI processing', 403);
  }

  const updatedMeeting = await Meeting.findByIdAndUpdate(meetingId, {
    status: 'COMPLETED',
    endedAt: new Date(),
  }, { new: true });

  if (countWords(transcript) < MIN_TRANSCRIPT_WORDS) {
    await AiSummary.findOneAndUpdate(
      { meetingId },
      {
        meetingId,
        status: 'FAILED',
        failureReason: EMPTY_TRANSCRIPT_REASON,
        transcript: transcript || '',
        attempts: 0,
      },
      { upsert: true, new: true }
    );
    emitSummaryStatus(meetingId, {
      status: 'FAILED',
      failureReason: EMPTY_TRANSCRIPT_REASON,
    });
    return { meeting: updatedMeeting, message: EMPTY_TRANSCRIPT_REASON };
  }

  await AiSummary.findOneAndUpdate(
    { meetingId },
    { meetingId, status: 'PENDING', failureReason: null, transcript },
    { upsert: true, new: true }
  );

  if (summaryQueue) {
    await summaryQueue.add('summarizeMeeting', { meetingId, transcript, userId }, SUMMARY_JOB_OPTIONS);
    return { meeting: updatedMeeting, message: 'AI summary is processing in the background' };
  }

  console.log('[processMeetingAI] Redis not available — running AI in detached background task');
  setImmediate(() => {
    runSummaryWithoutRedis(updatedMeeting, transcript).catch((err) => {
      console.error('[NoRedisAI] Unexpected background error:', err.message);
    });
  });

  return { meeting: updatedMeeting, message: 'AI summary is processing in the background (no-Redis mode)' };
};

const updateMeetingSummary = async (meetingId, summaryData, userId) => {
  const meeting = await Meeting.findById(meetingId);
  if (!meeting) {
    throw new AppError('Meeting not found', 404);
  }

  if (!isHost(meeting, userId) && !(await isAdmin(userId))) {
    throw new AppError('Only the host or an admin can update the summary', 403);
  }

  const allowed = ['recordingUrl'];
  const updateFields = {};
  for (const key of allowed) {
    if (summaryData[key] !== undefined) updateFields[key] = summaryData[key];
  }

  // Update AiSummary status separately
  if (summaryData.aiSummaryStatus) {
    const AiSummary = require('../models/AiSummary');
    await AiSummary.findOneAndUpdate(
      { meetingId },
      { status: summaryData.aiSummaryStatus },
      { new: true }
    );
  }

  const updatedMeeting = await Meeting.findByIdAndUpdate(meetingId, updateFields, { new: true });
  return updatedMeeting;
};

module.exports = {
  createMeeting,
  getMeetingsByWorkspace,
  getMeetingById,
  getMeetingSummary,
  updateMeeting,
  deleteMeeting,
  joinMeeting,
  leaveMeeting,
  processMeetingAI,
  runSummaryWithoutRedis,
  updateMeetingSummary
};

