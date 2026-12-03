const Meeting = require('../models/Meeting');
const Task = require('../models/Task');
const AiSummary = require('../models/AiSummary');
const Workspace = require('../models/Workspace');
const User = require('../models/User');
const aiService = require('../services/ai.service');
const { emitSummaryStatus } = require('../sockets/meeting.sockets');

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  console.log('[SummaryWorker] REDIS_URL not set — background AI worker DISABLED.');
  module.exports = null;
} else {
  const { Worker, UnrecoverableError } = require('bullmq');
  const { getRedisConnection } = require('../config/redis');

  const connection = getRedisConnection();

  const summaryWorker = new Worker('summaryQueue', async job => {
    const { meetingId, transcript } = job.data;
    const attemptNumber = (job.attemptsMade || 0) + 1;
    const startMs = Date.now();
    console.log(`[SummaryWorker] Processing meeting ${meetingId} (attempt ${attemptNumber})`);

    const meeting = await Meeting.findById(meetingId);
    if (!meeting) {
      throw new UnrecoverableError(`Meeting ${meetingId} not found.`);
    }

    await AiSummary.findOneAndUpdate(
      { meetingId },
      {
        meetingId,
        status: 'PROCESSING',
        attempts: attemptNumber,
        failureReason: null,
      },
      { upsert: true, new: true }
    );

    const aiResult = await aiService.processMeetingTranscript(transcript);
    const processingMs = Date.now() - startMs;

    await Meeting.findByIdAndUpdate(meetingId, {
      status: 'COMPLETED',
      endedAt: meeting.endedAt || new Date(),
    });

    await AiSummary.findOneAndUpdate(
      { meetingId },
      {
        meetingId,
        status: 'DRAFT',
        failureReason: null,
        attempts: attemptNumber,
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

    const workspace = await Workspace.findById(meeting.workspaceId);
    const memberIds = workspace ? workspace.memberIds.map(m => m.userId) : [];
    const workspaceUsers = memberIds.length > 0
      ? await User.find({ _id: { $in: memberIds } }).select('_id name displayName')
      : [];

    for (const taskData of (aiResult.tasks || [])) {
      let assigneeId = null;
      if (taskData.ownerName && taskData.ownerName !== 'Unassigned') {
        const regex = new RegExp(taskData.ownerName, 'i');
        const matchedUser = workspaceUsers.find(u => regex.test(u.displayName || u.name));
        if (matchedUser) {
          assigneeId = matchedUser._id;
        }
      }

      await Task.create({
        title: taskData.content || taskData.title,
        meetingId: meeting._id,
        workspaceId: meeting.workspaceId,
        status: 'TODO',
        source: 'AI',
        ownerName: taskData.ownerName || 'Unassigned',
        priority: ['HIGH', 'MEDIUM', 'LOW'].includes(taskData.priority) ? taskData.priority : 'MEDIUM',
        ...(assigneeId && { assigneeId }),
      });
    }

    emitSummaryStatus(meetingId, {
      status: 'DRAFT',
      chunkCount: aiResult.chunkCount || 1,
      processingMs,
      model: aiResult.model || aiService.GROQ_MODEL,
    });

    console.log(`[SummaryWorker] Successfully processed meeting ${meetingId} in ${processingMs}ms`);
    return { success: true, meetingId };
  }, {
    connection,
    concurrency: 1,
    // Reduce Redis polling/command usage on Upstash free tier.
    // Tradeoff: stalledInterval=60000ms means crashed/stalled jobs take up to ~60s to be detected and re-queued.
    drainDelay: 30,
    stalledInterval: 60000,
  });

  summaryWorker.on('failed', async (job, err) => {
    const meetingId = job?.data?.meetingId;
    const attemptsMade = job?.attemptsMade || 1;
    const maxAttempts = job?.opts?.attempts || 1;
    const isUnrecoverable =
      err instanceof UnrecoverableError ||
      err?.unrecoverable === true ||
      err?.name === 'UnrecoverableError' ||
      err?.name === 'NonRetryableError';
    const isFinalFailure = isUnrecoverable || attemptsMade >= maxAttempts;

    console.error(
      `[SummaryWorker] Job ${job?.id} attempt ${attemptsMade}/${maxAttempts} failed (final=${isFinalFailure}): ${err.message}`
    );

    if (isFinalFailure && meetingId) {
      const failureReason = aiService.sanitizeFailureReason(err);
      try {
        await AiSummary.findOneAndUpdate(
          { meetingId },
          {
            meetingId,
            status: 'FAILED',
            failureReason,
            attempts: attemptsMade,
          },
          { upsert: true, new: true }
        );
      } catch (dbErr) {
        console.error('[SummaryWorker] Failed to persist FAILED status:', dbErr.message);
      }

      emitSummaryStatus(meetingId, {
        status: 'FAILED',
        failureReason,
        attempts: attemptsMade,
      });
    }
  });

  module.exports = summaryWorker;
}

