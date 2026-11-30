
const Redis = require('ioredis');

let client = null;
let enabled = false;

const getRedisConnection = () => {
  if (!process.env.REDIS_URL) return null;
  const conn = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
  conn.on('error', (err) => console.error('[Redis] Connection error:', err.message));
  return conn;
};

const initRedis = () => {
  if (!process.env.REDIS_URL) {
    console.log('[Redis/BullMQ] STATUS: DISABLED (REDIS_URL not set — running without background queue)');
    enabled = false;
    return null;
  }

  console.log('[Redis/BullMQ] STATUS: ENABLED (Connecting to Redis...)');
  try {
    client = getRedisConnection();
    client.on('connect', () => {
      enabled = true;
      console.log('[Redis] Connected successfully');
    });
    client.on('error', (err) => {
      console.error('[Redis] Client error:', err.message);
    });
    return client;
  } catch (err) {
    console.error('[Redis] Failed to initialize:', err.message);
    enabled = false;
    return null;
  }
};

const blacklistToken = async (jti, ttlSeconds) => {
  if (!enabled || !client) return;
  try {
    await client.set(`bl:${jti}`, '1', 'EX', ttlSeconds);
  } catch (err) {
    console.error('[Redis] blacklistToken failed:', err.message);
  }
};

const isBlacklisted = async (jti) => {
  if (!enabled || !client) return false;
  try {
    const v = await client.get(`bl:${jti}`);
    return v === '1';
  } catch (err) {
    console.error('[Redis] isBlacklisted failed:', err.message);
    return false;
  }
};

const isRedisConnected = () => {
  return client ? (client.status === 'ready' || client.status === 'connect') : false;
};

const isRedisEnabled = () => {
  return Boolean(process.env.REDIS_URL);
};

module.exports = {
  initRedis,
  getRedisConnection,
  blacklistToken,
  isBlacklisted,
  isRedisConnected,
  isRedisEnabled,
};
