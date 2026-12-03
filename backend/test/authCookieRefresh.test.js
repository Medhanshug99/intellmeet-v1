const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

delete process.env.REDIS_URL;
delete process.env.MONGO_URI;
process.env.NODE_ENV = 'production';
process.env.JWT_ACCESS_SECRET = 'test_only_access_secret_32_chars_min';
process.env.JWT_REFRESH_SECRET = 'test_only_refresh_secret_32_chars_min';
process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_dummy_secret';

let memServer;
let httpServer;
let baseUrl;

test.before(async () => {
  memServer = await MongoMemoryServer.create();
  process.env.MONGO_URI = memServer.getUri();

  const { connectDB } = require('../src/config/db');
  await connectDB();

  const app = require('../src/app');
  assert.equal(app.get('trust proxy'), 1, 'trust proxy should be set to 1');

  const authService = require('../src/services/auth.service');
  await authService.registerUser({
    name: 'Cookie Tester',
    email: 'cookie.test@example.com',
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
  if (memServer) {
    await memServer.stop();
  }
});

test('login sets HttpOnly, Secure, SameSite=Lax, Path=/api/v1/auth cookie and /auth/refresh returns 200', async () => {
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'cookie.test@example.com',
      password: 'StrongPassword123!',
    }),
  });

  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.ok(loginBody.data && loginBody.data.accessToken, 'login should return accessToken');

  const setCookies = typeof loginRes.headers.getSetCookie === 'function'
    ? loginRes.headers.getSetCookie()
    : [loginRes.headers.get('set-cookie')].filter(Boolean);

  const refreshCookieHeader = setCookies.find((c) => c.startsWith('refreshToken='));
  assert.ok(refreshCookieHeader, `Expected refreshToken Set-Cookie header, got: ${JSON.stringify(setCookies)}`);

  assert.match(refreshCookieHeader, /HttpOnly/i);
  assert.match(refreshCookieHeader, /Secure/i);
  assert.match(refreshCookieHeader, /SameSite=Lax/i);
  assert.match(refreshCookieHeader, /Path=\/api\/v1\/auth/i);

  const cookiePair = refreshCookieHeader.split(';')[0];

  const refreshRes = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: cookiePair },
  });

  assert.equal(refreshRes.status, 200);
  const refreshBody = await refreshRes.json();
  assert.ok(refreshBody.data && refreshBody.data.accessToken, 'refresh should return new accessToken');

  const rotatedCookies = typeof refreshRes.headers.getSetCookie === 'function'
    ? refreshRes.headers.getSetCookie()
    : [refreshRes.headers.get('set-cookie')].filter(Boolean);
  const rotatedCookieHeader = rotatedCookies.find((c) => c.startsWith('refreshToken='));
  assert.ok(rotatedCookieHeader, 'refresh should rotate refreshToken cookie');
  assert.match(rotatedCookieHeader, /Path=\/api\/v1\/auth/i);

  const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
    method: 'POST',
    headers: { Cookie: rotatedCookieHeader.split(';')[0] },
  });
  assert.equal(logoutRes.status, 200);
  const logoutCookies = typeof logoutRes.headers.getSetCookie === 'function'
    ? logoutRes.headers.getSetCookie()
    : [logoutRes.headers.get('set-cookie')].filter(Boolean);
  const clearedHeader = logoutCookies.find((c) => c.startsWith('refreshToken='));
  assert.ok(clearedHeader, 'logout should clear refreshToken cookie');
  assert.match(clearedHeader, /Path=\/api\/v1\/auth/i);
});
