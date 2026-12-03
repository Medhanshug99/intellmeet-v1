const express = require('express');
const { body } = require('express-validator');
const { validate } = require('../middlewares/validate.middleware');
const meetingController = require('../controllers/meeting.controller');
const {
  requireAuth,
  optionalAuth,
  requireWorkspaceMember,
  requireMeetingHost,
} = require('../middlewares/auth.middleware');

const router = express.Router();

router.route('/')
  .post(
    requireAuth,
    requireWorkspaceMember('workspace'),
    [
      body('title', 'Title is required').not().isEmpty(),
      body('workspace', 'Workspace ID is required').not().isEmpty(),
      body('scheduledStartTime', 'Scheduled start time is required').isISO8601()
    ],
    validate,
    meetingController.createMeeting
  )
  .get(requireAuth, requireWorkspaceMember('workspaceId'), meetingController.getMeetings);

router.route('/:id')
  .get(optionalAuth, meetingController.getMeeting)
  .patch(requireAuth, requireMeetingHost('id'), meetingController.updateMeeting)
  .delete(requireAuth, requireMeetingHost('id'), meetingController.deleteMeeting);

router.post('/:id/join', optionalAuth, meetingController.joinMeeting);
router.post('/:id/leave', requireAuth, meetingController.leaveMeeting);
router.post('/:id/process-ai', requireAuth, requireMeetingHost('id'), meetingController.processMeetingAI);
router.route('/:id/summary')
  .get(requireAuth, meetingController.getSummary)
  .patch(requireAuth, requireMeetingHost('id'), meetingController.updateSummary);
router.get('/:id/token', optionalAuth, meetingController.generateToken);

module.exports = router;
