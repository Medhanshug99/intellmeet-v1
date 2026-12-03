const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { AppError } = require('./error.middleware');
const User = require('../models/User');
const Workspace = require('../models/Workspace');
const Meeting = require('../models/Meeting');
const Task = require('../models/Task');
const { getAccessSecret } = require('../services/auth.service');
const { ROLES, hasRole, normalizeAccessRole } = require('../config/roles');

function extractBearerToken(req) {
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    return req.headers.authorization.split(' ')[1];
  }
  return null;
}

const requireAuth = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);

    if (!token) {
      return next(new AppError('Not authorized to access this route. No token provided.', 401));
    }

    try {
      const decoded = jwt.verify(token, getAccessSecret());
      const dbUser = await User.findById(decoded.id).select('-__v');

      if (!dbUser) {
        return next(new AppError('The user belonging to this token no longer exists.', 401));
      }

      req.user = dbUser;
      next();
    } catch (error) {
      return next(new AppError('Not authorized to access this route. Token invalid or expired.', 401));
    }
  } catch (error) {
    next(error);
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      req.user = null;
      return next();
    }

    try {
      const decoded = jwt.verify(token, getAccessSecret());
      const dbUser = await User.findById(decoded.id).select('-__v');
      if (!dbUser) {
        return next(new AppError('The user belonging to this token no longer exists.', 401));
      }
      req.user = dbUser;
      return next();
    } catch (error) {
      return next(new AppError('Not authorized to access this route. Token invalid or expired.', 401));
    }
  } catch (error) {
    return next(error);
  }
};

const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    if (!hasRole(req.user.role, roles)) {
      return next(new AppError(`User role ${req.user.role} is not authorized to access this route`, 403));
    }
    return next();
  };
};

const requireWorkspaceMember = (paramName = 'id') => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return next(new AppError('Authentication required.', 401));
      }

      const workspaceId =
        (req.params && req.params[paramName]) ||
        (req.body && (req.body[paramName] || req.body.workspace)) ||
        (req.query && (req.query[paramName] || req.query.workspaceId));

      if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
        return next(new AppError('Workspace not found', 404));
      }

      const workspace = await Workspace.findById(workspaceId);
      if (!workspace) {
        return next(new AppError('Workspace not found', 404));
      }

      if (normalizeAccessRole(req.user.role) === ROLES.ADMIN) {
        req.workspace = workspace;
        return next();
      }

      const userIdStr = req.user._id.toString();
      const isMember =
        workspace.ownerId.toString() === userIdStr ||
        workspace.memberIds.some((m) => m.userId.toString() === userIdStr);

      if (!isMember) {
        return next(new AppError('Forbidden: workspace membership required', 403));
      }

      req.workspace = workspace;
      return next();
    } catch (error) {
      return next(error);
    }
  };
};

const requireTaskWorkspaceMember = (paramName = 'id') => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return next(new AppError('Authentication required.', 401));
      }

      const taskId = req.params && req.params[paramName];
      if (!taskId || !mongoose.Types.ObjectId.isValid(taskId)) {
        return next(new AppError('Task not found', 404));
      }

      const task = await Task.findById(taskId);
      if (!task) {
        return next(new AppError('Task not found', 404));
      }

      const workspace = await Workspace.findById(task.workspaceId);
      if (!workspace) {
        return next(new AppError('Workspace not found', 404));
      }

      if (normalizeAccessRole(req.user.role) === ROLES.ADMIN) {
        req.task = task;
        req.workspace = workspace;
        return next();
      }

      const userIdStr = req.user._id.toString();
      const isMember =
        workspace.ownerId.toString() === userIdStr ||
        workspace.memberIds.some((m) => m.userId.toString() === userIdStr);

      if (!isMember) {
        return next(new AppError('Forbidden: workspace membership required', 403));
      }

      req.task = task;
      req.workspace = workspace;
      return next();
    } catch (error) {
      return next(error);
    }
  };
};

const requireMeetingHost = (paramName = 'id') => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return next(new AppError('Authentication required.', 401));
      }

      const meetingId = req.params && req.params[paramName];
      if (!meetingId || !mongoose.Types.ObjectId.isValid(meetingId)) {
        return next(new AppError('Meeting not found', 404));
      }

      const meeting = await Meeting.findById(meetingId);
      if (!meeting) {
        return next(new AppError('Meeting not found', 404));
      }

      const isAdmin = normalizeAccessRole(req.user.role) === ROLES.ADMIN;
      const isHost = meeting.hostId.toString() === req.user._id.toString();

      if (!isHost && !isAdmin) {
        return next(new AppError('Forbidden: only the meeting host or an admin can perform this action', 403));
      }

      req.meeting = meeting;
      return next();
    } catch (error) {
      return next(error);
    }
  };
};

module.exports = {
  protect: requireAuth,
  requireAuth,
  optionalAuth,
  authorize: requireRole,
  requireRole,
  requireWorkspaceMember,
  requireTaskWorkspaceMember,
  requireMeetingHost,
};
