const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'development';
process.env.JWT_ACCESS_SECRET = 'test_only_access_secret_32_chars_min';
process.env.JWT_REFRESH_SECRET = 'test_only_refresh_secret_32_chars_min';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

let memServer;
let httpServer;
let baseUrl;
let RefreshToken;
let OtpToken;
let User;
let authService;
let capturedOtps = [];

function extractCookieValue(res, name = 'refreshToken') {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const match = cookies.find((c) => c.startsWith(`${name}=`));
  if (!match) return { header: null, value: null };
  const pair = match.split(';')[0];
  const value = pair.slice(name.length + 1);
  return { header: match, value };
}

test.before(async () => {
  memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  await connectDB();

  // Stub mailerService before loading otp.service/auth.controller/app
  const mailerService = require('../src/services/mailer.service');
  mailerService.sendOtpEmail = async (to, otp, type) => {
    capturedOtps.push({ to, otp, type });
  };

  User = require('../src/models/User');
  RefreshToken = require('../src/models/RefreshToken');
  OtpToken = require('../src/models/OtpToken');
  authService = require('../src/services/auth.service');
  const app = require('../src/app');

  await authService.registerUser({
    name: 'Batch3 Tester',
    email: 'batch3@example.com',
    password: 'StrongPassword123!',
  });

  httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  baseUrl = `http://127.0.0.1:${port}/api/v1`;
});

test.after(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await mongoose.disconnect();
  if (memServer) await memServer.stop();
});

test('login sets cookie and stores sha256 hashed RefreshToken record with jti and familyId', async () => {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });

  assert.equal(res.status, 200);
  const { header, value: rawRefresh } = extractCookieValue(res);
  assert.ok(header && rawRefresh);
  assert.match(header, /HttpOnly/i);

  const decoded = jwt.verify(rawRefresh, process.env.JWT_REFRESH_SECRET);
  assert.ok(decoded.jti);
  assert.ok(decoded.familyId);

  const stored = await RefreshToken.findOne({ jti: decoded.jti }).lean();
  assert.ok(stored);
  const expectedHash = crypto.createHash('sha256').update(rawRefresh).digest('hex');
  assert.equal(stored.tokenHash, expectedHash);
  assert.notEqual(stored.tokenHash, rawRefresh);
  assert.equal(stored.familyId, decoded.familyId);
  assert.equal(stored.revokedAt, null);
});

test('refresh rotates token atomically and grace window allows immediate double-request', async () => {
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });
  const { value: token1 } = extractCookieValue(loginRes);
  const decoded1 = jwt.verify(token1, process.env.JWT_REFRESH_SECRET);

  // First refresh rotates token1 -> token2
  const r1 = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${token1}` },
  });
  assert.equal(r1.status, 200);
  const { value: token2 } = extractCookieValue(r1);
  assert.ok(token2 && token2 !== token1);
  const decoded2 = jwt.verify(token2, process.env.JWT_REFRESH_SECRET);
  assert.equal(decoded2.familyId, decoded1.familyId);

  const oldRecord = await RefreshToken.findOne({ jti: decoded1.jti }).lean();
  assert.ok(oldRecord.revokedAt);
  assert.equal(oldRecord.replacedByJti, decoded2.jti);

  // Grace window: replaying token1 within 10s succeeds and does NOT revoke token2
  const rGrace = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${token1}` },
  });
  assert.equal(rGrace.status, 200);
  const activeToken2 = await RefreshToken.findOne({ jti: decoded2.jti }).lean();
  assert.equal(activeToken2.revokedAt, null);
});

test('replaying revoked token outside grace window revokes whole family and returns 401', async () => {
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });
  const { value: token1 } = extractCookieValue(loginRes);
  const decoded1 = jwt.verify(token1, process.env.JWT_REFRESH_SECRET);

  const r1 = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${token1}` },
  });
  assert.equal(r1.status, 200);
  const { value: token2 } = extractCookieValue(r1);
  const decoded2 = jwt.verify(token2, process.env.JWT_REFRESH_SECRET);

  // Backdate revokedAt beyond the 10s grace window
  await RefreshToken.updateOne(
    { jti: decoded1.jti },
    { $set: { revokedAt: new Date(Date.now() - 20_000) } }
  );

  // Replay token1 -> reuse detected -> 401 and entire family revoked
  const replayRes = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${token1}` },
  });
  assert.equal(replayRes.status, 401);

  const token2AfterReplay = await RefreshToken.findOne({ jti: decoded2.jti }).lean();
  assert.ok(token2AfterReplay.revokedAt, 'token2 in same family must be revoked on reuse');

  // token2 can no longer refresh
  const r2 = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${token2}` },
  });
  assert.equal(r2.status, 401);
});

test('logout revokes current token family and logout-all revokes every family for user', async () => {
  // Session A
  const loginA = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });
  const { value: tokenA } = extractCookieValue(loginA);

  // Session B & C
  const loginB = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });
  const { value: tokenB } = extractCookieValue(loginB);
  const loginBData = await loginB.json();
  const accessB = loginBData.data.accessToken;

  const loginC = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', password: 'StrongPassword123!' }),
  });
  const { value: tokenC } = extractCookieValue(loginC);

  // Logout session A only
  const logoutA = await fetch(`${baseUrl}/auth/logout`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${tokenA}` },
  });
  assert.equal(logoutA.status, 200);

  const refreshA = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${tokenA}` },
  });
  assert.equal(refreshA.status, 401);

  // Session B still works before logout-all
  const refreshB = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${tokenB}` },
  });
  assert.equal(refreshB.status, 200);
  const { value: tokenB2 } = extractCookieValue(refreshB);

  // Logout-all using accessB
  const logoutAllRes = await fetch(`${baseUrl}/auth/logout-all`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessB}` },
  });
  assert.equal(logoutAllRes.status, 200);

  // Both B2 and C are now revoked
  const refreshB2 = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${tokenB2}` },
  });
  assert.equal(refreshB2.status, 401);

  const refreshC = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${tokenC}` },
  });
  assert.equal(refreshC.status, 401);
});

test('expired refresh token fails with 401', async () => {
  const user = await User.findOne({ email: 'batch3@example.com' }).lean();
  const expiredJwt = jwt.sign(
    { id: user._id, jti: 'expired-jti', familyId: 'expired-family' },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: -10 }
  );

  const res = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `refreshToken=${expiredJwt}` },
  });
  assert.equal(res.status, 401);
});

test('OTP is stored hashed, wrong OTP fails, and valid OTP verifies and deletes record', async () => {
  capturedOtps = [];
  const sendRes = await fetch(`${baseUrl}/auth/send-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', type: 'login' }),
  });
  assert.equal(sendRes.status, 200);
  assert.equal(capturedOtps.length, 1);

  const rawOtp = capturedOtps[0].otp;
  const otpRecord = await OtpToken.findOne({ email: 'batch3@example.com', type: 'login' }).lean();
  assert.ok(otpRecord);
  assert.notEqual(otpRecord.tokenHash, rawOtp, 'OTP must not be stored in plaintext');

  // Wrong OTP fails with 400 and increments attempts
  const wrongOtp = rawOtp === '000000' ? '111111' : '000000';
  const badRes = await fetch(`${baseUrl}/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', token: wrongOtp, type: 'login' }),
  });
  assert.equal(badRes.status, 400);

  const afterBad = await OtpToken.findById(otpRecord._id).lean();
  assert.equal(afterBad.attempts, 1);

  // Correct OTP succeeds, issues session cookie, and deletes OTP record
  const okRes = await fetch(`${baseUrl}/auth/verify-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'batch3@example.com', token: rawOtp, type: 'login' }),
  });
  assert.equal(okRes.status, 200);
  const { value: otpRefresh } = extractCookieValue(okRes);
  assert.ok(otpRefresh);

  const deletedCheck = await OtpToken.findById(otpRecord._id).lean();
  assert.equal(deletedCheck, null, 'OTP record should be deleted after successful verification');
});
