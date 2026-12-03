const express = require('express');
const { body } = require('express-validator');
const { validate } = require('../middlewares/validate.middleware');
const taskController = require('../controllers/task.controller');
const { requireAuth, requireWorkspaceMember, requireTaskWorkspaceMember } = require('../middlewares/auth.middleware');

const router = express.Router();

router.use(requireAuth);

router.route('/')
  .post(
    requireWorkspaceMember('workspace'),
    [
      body('content', 'Task content is required').trim().not().isEmpty(),
      body('workspace', 'Workspace ID is required').not().isEmpty()
    ],
    validate,
    taskController.createTask
  )
  .get(requireWorkspaceMember('workspaceId'), taskController.getTasks);

router.route('/:id')
  .patch(
    requireTaskWorkspaceMember('id'),
    [
      body('status').optional().isIn(['Todo', 'InProgress', 'Done']).withMessage('Invalid status')
    ],
    validate,
    taskController.updateTask
  )
  .delete(requireTaskWorkspaceMember('id'), taskController.deleteTask);

module.exports = router;
