/**
 * Centralized 4-tier RBAC Role Model and Permission Matrix.
 *
 * Scope distinction:
 * - Global roles (stored on User.role): ADMIN, MEMBER (and legacy billing value PRO).
 * - Per-resource roles:
 *   - HOST: user who owns/created a specific Meeting (meeting.hostId === user._id).
 *   - Workspace MEMBER / Owner: membership in Workspace.memberIds (or workspace.ownerId).
 * - GUEST: unauthenticated visitor or authenticated non-member accessing a meeting
 *   via its direct join link.
 *
 * Note on PRO:
 * User.role enum is ['MEMBER', 'HOST', 'ADMIN', 'PRO']. Payment verification
 * currently writes role: 'PRO' onto User. PRO is a subscription/plan tier, NOT an
 * elevated access-control role; normalizeAccessRole('PRO') maps it to MEMBER, and
 * 'PRO' is retained in the Mongoose enum so existing records remain valid.
 */

const ROLES = Object.freeze({
  GUEST: 'GUEST',
  MEMBER: 'MEMBER',
  HOST: 'HOST',
  ADMIN: 'ADMIN',
});

const PERMISSIONS = Object.freeze({
  MEETING_JOIN_BY_LINK: 'meeting:join_by_link',
  MEETING_VIEW_BY_LINK: 'meeting:view_by_link',
  MEETING_TOKEN: 'meeting:token',
  MEETING_CREATE: 'meeting:create',
  MEETING_MUTATE: 'meeting:mutate',
  MEETING_PROCESS_AI: 'meeting:process_ai',
  MEETING_HOST_SOCKET: 'meeting:host_socket',
  WORKSPACE_CREATE: 'workspace:create',
  WORKSPACE_READ: 'workspace:read',
  WORKSPACE_INVITE: 'workspace:invite',
  WORKSPACE_ANALYTICS: 'workspace:analytics',
  TASK_MUTATE: 'task:mutate',
  PAYMENT_MANAGE: 'payment:manage',
  USER_SELF: 'user:self',
});

const PERMISSION_MATRIX = Object.freeze({
  [PERMISSIONS.MEETING_JOIN_BY_LINK]: [ROLES.GUEST, ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_VIEW_BY_LINK]: [ROLES.GUEST, ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_TOKEN]: [ROLES.GUEST, ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_CREATE]: [ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_MUTATE]: [ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_PROCESS_AI]: [ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.MEETING_HOST_SOCKET]: [ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.WORKSPACE_CREATE]: [ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.WORKSPACE_READ]: [ROLES.MEMBER, ROLES.ADMIN],
  [PERMISSIONS.WORKSPACE_INVITE]: [ROLES.MEMBER, ROLES.ADMIN],
  [PERMISSIONS.WORKSPACE_ANALYTICS]: [ROLES.MEMBER, ROLES.ADMIN],
  [PERMISSIONS.TASK_MUTATE]: [ROLES.MEMBER, ROLES.ADMIN],
  [PERMISSIONS.PAYMENT_MANAGE]: [ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
  [PERMISSIONS.USER_SELF]: [ROLES.MEMBER, ROLES.HOST, ROLES.ADMIN],
});

function normalizeAccessRole(userRole) {
  if (!userRole) return ROLES.GUEST;
  const upper = String(userRole).toUpperCase();
  if (upper === 'PRO') return ROLES.MEMBER;
  if (ROLES[upper]) return ROLES[upper];
  return ROLES.MEMBER;
}

function hasRole(userRole, allowedRoles = []) {
  const normalized = normalizeAccessRole(userRole);
  if (normalized === ROLES.ADMIN) return true;
  return allowedRoles.includes(normalized);
}

module.exports = {
  ROLES,
  PERMISSIONS,
  PERMISSION_MATRIX,
  normalizeAccessRole,
  hasRole,
};
