const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const User = require('../models/User');
const RefreshToken = require('../models/RefreshToken');
const { AppError } = require('../middlewares/error.middleware');

const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 10-second grace window prevents legitimate concurrent frontend refresh calls
// (e.g., parallel 401 interceptor retries) from triggering false-positive reuse revocation.
const REFRESH_GRACE_WINDOW_MS = 10 * 1000;

const DEV_FALLBACK_ACCESS_SECRET = 'dev_only_jwt_access_secret_do_not_use_in_prod';
const DEV_FALLBACK_REFRESH_SECRET = 'dev_only_jwt_refresh_secret_do_not_use_in_prod';

const getAccessSecret = () => {
  if (process.env.JWT_ACCESS_SECRET) return process.env.JWT_ACCESS_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_ACCESS_SECRET is required in production.');
  }
  return DEV_FALLBACK_ACCESS_SECRET;
};

const getRefreshSecret = () => {
  if (process.env.JWT_REFRESH_SECRET) return process.env.JWT_REFRESH_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_REFRESH_SECRET is required in production.');
  }
  return DEV_FALLBACK_REFRESH_SECRET;
};

const hashToken = (rawToken) =>
  crypto.createHash('sha256').update(String(rawToken)).digest('hex');

const generateTokens = (userId, { jti = null, familyId = null } = {}) => {
  const tokenJti = jti || crypto.randomUUID();
  const tokenFamilyId = familyId || crypto.randomUUID();

  const accessToken = jwt.sign(
    { id: userId },
    getAccessSecret(),
    { expiresIn: '15m' }
  );

  const refreshToken = jwt.sign(
    { id: userId, jti: tokenJti, familyId: tokenFamilyId },
    getRefreshSecret(),
    { expiresIn: '7d' }
  );

  return { accessToken, refreshToken, jti: tokenJti, familyId: tokenFamilyId };
};

const issueSessionTokens = async (userId, { familyId = null, userAgent = null, ip = null } = {}) => {
  const { accessToken, refreshToken, jti, familyId: resolvedFamilyId } = generateTokens(userId, { familyId });

  await RefreshToken.create({
    userId,
    jti,
    familyId: resolvedFamilyId,
    tokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    userAgent: userAgent ? String(userAgent).slice(0, 512) : null,
    ip: ip ? String(ip).slice(0, 128) : null,
  });

  return { accessToken, refreshToken, jti, familyId: resolvedFamilyId };
};

const registerUser = async ({ name, email, password }) => {
  const normalizedEmail = email.toLowerCase().trim();

  const existingUser = await User.findOne({ email: normalizedEmail });

  if (existingUser) {
    throw new AppError(
      'An account with this email already exists. Please sign in instead.',
      409,
      [{ field: 'email', message: 'Email already registered' }]
    );
  }

  const userData = {
    name: name.trim(),
    displayName: name.trim(),
    email: normalizedEmail,
    role: 'MEMBER',
  };

  if (password) {
    const salt = await bcrypt.genSalt(10);
    userData.password = await bcrypt.hash(password, salt);
  }

  const newUser = await User.create(userData);

  return {
    user: newUser,
    emailVerificationSent: false,
    message: 'Registration successful.',
  };
};

const checkUserExists = async (email) => {
  const user = await User.findOne({ email: email.toLowerCase().trim() }).select('id email displayName');
  return user;
};

const loginUser = async (email, password, meta = {}) => {
  const normalizedEmail = email.toLowerCase().trim();

  const user = await User.findOne({ email: normalizedEmail }).select('+password');
  
  if (!user) {
    throw new AppError('Invalid email or password', 401);
  }

  if (!user.password) {
    throw new AppError('This account does not have a password set. Please log in with a code.', 401);
  }

  const isMatch = await bcrypt.compare(password, user.password);
  
  if (!isMatch) {
    throw new AppError('Invalid email or password', 401);
  }

  const { accessToken, refreshToken } = await issueSessionTokens(user._id, meta);

  const userObject = user.toObject();
  delete userObject.password;

  return { accessToken, refreshToken, user: userObject };
};

const refreshAccessToken = async (refreshToken, meta = {}) => {
  if (!refreshToken) {
    throw new AppError('Refresh token required', 401);
  }

  let decoded;
  try {
    decoded = jwt.verify(refreshToken, getRefreshSecret());
  } catch (error) {
    throw new AppError('Invalid or expired refresh token', 401);
  }

  if (!decoded || !decoded.id || !decoded.jti || !decoded.familyId) {
    throw new AppError('Invalid refresh token payload', 401);
  }

  const user = await User.findById(decoded.id);
  if (!user) {
    throw new AppError('Invalid token', 401);
  }

  const now = new Date();
  const tokenHash = hashToken(refreshToken);
  const newJti = crypto.randomUUID();

  // Atomic claim ensures two concurrent refresh requests with the same token cannot both succeed.
  const claimed = await RefreshToken.findOneAndUpdate(
    {
      jti: decoded.jti,
      userId: user._id,
      tokenHash,
      revokedAt: null,
      expiresAt: { $gt: now },
    },
    {
      $set: {
        revokedAt: now,
        replacedByJti: newJti,
      },
    },
    { new: false }
  );

  if (!claimed) {
    const existing = await RefreshToken.findOne({ jti: decoded.jti, tokenHash });
    if (existing && existing.revokedAt) {
      const elapsedSinceRevokedMs = now.getTime() - existing.revokedAt.getTime();
      if (existing.replacedByJti && elapsedSinceRevokedMs <= REFRESH_GRACE_WINDOW_MS) {
        const activeReplacement = await RefreshToken.findOne({
          jti: existing.replacedByJti,
          revokedAt: null,
          expiresAt: { $gt: now },
        }).select('_id');

        if (activeReplacement) {
          const { accessToken } = generateTokens(user._id, {
            jti: existing.replacedByJti,
            familyId: existing.familyId,
          });
          return { accessToken, newRefreshToken: null, user };
        }
      }

      // Reuse detected outside grace window (or on an explicitly revoked family) -> revoke entire family
      await RefreshToken.updateMany(
        { familyId: existing.familyId, revokedAt: null },
        { $set: { revokedAt: now } }
      );
      console.warn(
        `[Security] Refresh token reuse detected for user=${existing.userId} family=${existing.familyId} jti=${existing.jti}; revoked token family.`
      );
      throw new AppError('Refresh token reuse detected. Session revoked.', 401);
    }

    throw new AppError('Invalid or expired refresh token', 401);
  }

  const { accessToken, refreshToken: newRefreshToken } = generateTokens(user._id, {
    jti: newJti,
    familyId: claimed.familyId,
  });

  await RefreshToken.create({
    userId: user._id,
    jti: newJti,
    familyId: claimed.familyId,
    tokenHash: hashToken(newRefreshToken),
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    userAgent: meta.userAgent ? String(meta.userAgent).slice(0, 512) : null,
    ip: meta.ip ? String(meta.ip).slice(0, 128) : null,
  });

  return { accessToken, newRefreshToken, user };
};

const revokeSessionFamilyByToken = async (refreshToken) => {
  if (!refreshToken) return;
  try {
    const decoded = jwt.verify(refreshToken, getRefreshSecret());
    if (decoded && decoded.familyId) {
      await RefreshToken.updateMany(
        { familyId: decoded.familyId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
    }
  } catch (_) {
    // Ignore invalid/expired token on logout; cookie will still be cleared.
  }
};

const revokeAllUserTokens = async (userId) => {
  if (!userId) return;
  await RefreshToken.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
};

module.exports = {
  registerUser,
  loginUser,
  checkUserExists,
  generateTokens,
  issueSessionTokens,
  hashToken,
  refreshAccessToken,
  revokeSessionFamilyByToken,
  revokeAllUserTokens,
  getAccessSecret,
  getRefreshSecret,
};
