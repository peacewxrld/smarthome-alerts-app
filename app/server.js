'use strict';

const http = require('node:http');
const os = require('node:os');
const { URL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const { createClient } = require('./redis-client');
const packageInfo = require('./package.json');

const DEFAULTS = Object.freeze({
  port: 8112,
  warmupMs: 1500,
  alertThresholdC: 28,
  smartHomeZone: 'main-building',
  serviceName: 'alerts',
  appVersion: packageInfo.version,
  studentId: '230270',
  studentVariant: '32',
  githubUsername: 'peacewxrld',
  course: 'RSIOT',
  redisHost: 'smartdom-redis-0.smartdom-redis-hl.gitops32.svc.cluster.local',
  redisPort: 6379,
  redisKeyPrefix: 'smartdom:',
});

function readInteger(value, fallback, name, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function loadConfig(env = process.env) {
  const alertThresholdC = Number(env.ALERT_THRESHOLD_C ?? DEFAULTS.alertThresholdC);
  if (!Number.isFinite(alertThresholdC) || alertThresholdC < -50 || alertThresholdC > 100) {
    throw new Error('ALERT_THRESHOLD_C must be a number between -50 and 100');
  }

  return Object.freeze({
    port: readInteger(env.PORT, DEFAULTS.port, 'PORT', 0, 65535),
    warmupMs: readInteger(env.WARMUP_MS, DEFAULTS.warmupMs, 'WARMUP_MS', 0, 120000),
    alertThresholdC,
    smartHomeZone: String(env.SMART_HOME_ZONE || DEFAULTS.smartHomeZone).slice(0, 80),
    serviceName: String(env.SERVICE_NAME || DEFAULTS.serviceName).slice(0, 80),
    appVersion: String(env.APP_VERSION || DEFAULTS.appVersion).slice(0, 80),
    studentId: String(env.STU_ID || DEFAULTS.studentId),
    studentVariant: String(env.STU_VARIANT || DEFAULTS.studentVariant),
    githubUsername: String(env.GITHUB_USERNAME || DEFAULTS.githubUsername),
    course: String(env.COURSE || DEFAULTS.course),
    redisHost: String(env.REDIS_HOST || DEFAULTS.redisHost),
    redisPort: readInteger(env.REDIS_PORT, DEFAULTS.redisPort, 'REDIS_PORT', 1, 65535),
    redisKeyPrefix: String(env.REDIS_KEY_PREFIX || DEFAULTS.redisKeyPrefix).slice(0, 80),
    redisPassword: String(env.REDIS_PASSWORD || ''),
  });
}

function writeLog(level, event, fields = {}) {
  const record = { timestamp: new Date().toISOString(), level, event, ...fields };
  const line = JSON.stringify(record);
  if (level === 'ERROR' || level === 'WARN') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

function sendJson(response, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function readJson(request, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body is too large'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function redisIsReady(redisClient) {
  return Boolean(redisClient && redisClient.isReady === true);
}

async function getAlertThreshold(redisClient, fallback, keyPrefix = 'smartdom:') {
  const stored = await redisClient.get(`${keyPrefix}config:alert_threshold_c`);
  if (stored === null || stored === undefined || stored === '') return fallback;
  const parsed = Number(stored);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function validateDeviceId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(value);
}

function createRequestHandler(config, state, redisClient, logger = writeLog) {
  return async (request, response) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const method = request.method || 'GET';

    if (method === 'GET' && url.pathname === '/health/live') {
      // Liveness deliberately checks only this HTTP process. Redis is checked by readiness.
      return sendJson(response, state.serverListening && !state.shuttingDown ? 200 : 503, {
        status: state.serverListening && !state.shuttingDown ? 'alive' : 'stopping',
      });
    }

    if (method === 'GET' && url.pathname === '/health/ready') {
      const ready = state.serverListening && !state.shuttingDown
        && Date.now() - state.startedAt >= config.warmupMs
        && redisIsReady(redisClient);
      return sendJson(response, ready ? 200 : 503, {
        status: ready ? 'ready' : 'not-ready',
        redis: redisIsReady(redisClient) ? 'ready' : 'unavailable',
        shuttingDown: state.shuttingDown,
      });
    }

    if (method === 'GET' && url.pathname === '/') {
      return sendJson(response, 200, {
        service: config.serviceName,
        platform: 'SmartHome',
        subsystem: 'alerts',
        version: config.appVersion,
        pod: os.hostname(),
        variant: Number(config.studentVariant),
        storage: 'redis',
        release: 'r20261210-001816',
      });
    }

    if (url.pathname.startsWith('/health/') && method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return sendJson(response, 405, { error: 'Method not allowed' });
    }

    if (!redisIsReady(redisClient)) {
      return sendJson(response, 503, { error: 'Redis is not ready', service: config.serviceName });
    }

    try {
      if (method === 'GET' && url.pathname === '/api/v1/status') {
        return sendJson(response, 200, {
          platform: 'SmartHome',
          subsystem: 'alerts',
          status: 'operational',
          service: config.serviceName,
          version: config.appVersion,
          pod: os.hostname(),
          storage: { engine: 'Redis', connected: true, host: config.redisHost, port: config.redisPort },
          student: {
            id: config.studentId,
            variant: Number(config.studentVariant),
            slug: `${config.studentId}-v${config.studentVariant}`,
          },
          configuration: {
            alertThresholdC: await getAlertThreshold(redisClient, config.alertThresholdC, config.redisKeyPrefix),
            smartHomeZone: config.smartHomeZone,
            secretConfigured: Boolean(config.redisPassword),
          },
        });
      }

      if (method === 'GET' && url.pathname === '/api/v1/devices') {
        const items = [];
        for await (const key of redisClient.scanIterator({ MATCH: `${config.redisKeyPrefix}device:*`, COUNT: 100 })) {
          const prefix = `${config.redisKeyPrefix}device:`;
          const fields = await redisClient.hGetAll(key);
          items.push({ id: key.slice(prefix.length), ...fields });
        }
        items.sort((a, b) => a.id.localeCompare(b.id));
        return sendJson(response, 200, { count: items.length, items });
      }

      const deviceMatch = url.pathname.match(/^\/api\/v1\/devices\/([^/]+)$/);
      if (method === 'GET' && deviceMatch) {
        const deviceId = decodeURIComponent(deviceMatch[1]);
        if (!validateDeviceId(deviceId)) return sendJson(response, 400, { error: 'Invalid deviceId' });
        const fields = await redisClient.hGetAll(`${config.redisKeyPrefix}device:${deviceId}`);
        if (!Object.keys(fields).length) return sendJson(response, 404, { error: 'Device not found', deviceId });
        return sendJson(response, 200, { id: deviceId, ...fields });
      }

      const readingsMatch = url.pathname.match(/^\/api\/v1\/readings\/([^/]+)$/);
      if (method === 'GET' && readingsMatch) {
        const deviceId = decodeURIComponent(readingsMatch[1]);
        if (!validateDeviceId(deviceId)) return sendJson(response, 400, { error: 'Invalid deviceId' });
        const items = await redisClient.lRange(`${config.redisKeyPrefix}readings:${deviceId}`, 0, -1);
        return sendJson(response, 200, { deviceId, count: items.length, items });
      }

      if (method === 'GET' && url.pathname === '/api/v1/alerts') {
        const rawItems = await redisClient.lRange(`${config.redisKeyPrefix}alerts`, 0, 99);
        const items = rawItems.map((item) => {
          try { return JSON.parse(item); } catch { return { raw: item }; }
        });
        return sendJson(response, 200, { count: items.length, items });
      }

      if (method === 'POST' && url.pathname === '/api/v1/telemetry') {
        const payload = await readJson(request);
        const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        const value = payload.value ?? payload.temperatureC;
        const type = String(payload.type || (payload.temperatureC !== undefined ? 'temperature' : 'temperature')).trim().toLowerCase();
        const room = String(payload.room || 'unknown').trim().slice(0, 80);
        const unit = String(payload.unit || (type === 'temperature' ? 'C' : '')).trim().slice(0, 20);
        const numericValue = typeof value === 'number' ? value : Number(value);
        const validValue = type === 'contact'
          ? ['open', 'closed', 'true', 'false'].includes(String(value).toLowerCase())
          : Number.isFinite(numericValue);
        if (!validateDeviceId(deviceId) || !validValue || room.length === 0) {
          return sendJson(response, 422, {
            error: 'Validation failed',
            required: {
              deviceId: 'identifier, 1..80 characters',
              value: 'finite number (or open/closed for contact devices)',
              room: 'non-empty string',
            },
          });
        }
        if (type === 'temperature' && (numericValue < -50 || numericValue > 100)) {
          return sendJson(response, 422, { error: 'Temperature must be between -50 and 100 C' });
        }
        if (type === 'humidity' && (numericValue < 0 || numericValue > 100)) {
          return sendJson(response, 422, { error: 'Humidity must be between 0 and 100 percent' });
        }

        const storedValue = String(value);
        const threshold = await getAlertThreshold(redisClient, config.alertThresholdC, config.redisKeyPrefix);
        const alert = type === 'temperature' && numericValue > threshold;
        const timestamp = new Date().toISOString();
        const deviceKey = `${config.redisKeyPrefix}device:${deviceId}`;
        const readingsKey = `${config.redisKeyPrefix}readings:${deviceId}`;
        await redisClient.hSet(deviceKey, {
          room,
          type,
          unit,
          last_value: storedValue,
          updated_at: timestamp,
        });
        await redisClient.rPush(readingsKey, storedValue);
        await redisClient.lTrim(readingsKey, -100, -1);

        let alertRecord = null;
        if (alert) {
          alertRecord = {
            id: `${deviceId}:${Date.now()}`,
            deviceId,
            room,
            type,
            value: numericValue,
            unit,
            thresholdC: threshold,
            timestamp,
            status: 'triggered',
          };
          await redisClient.rPush(`${config.redisKeyPrefix}alerts`, JSON.stringify(alertRecord));
          await redisClient.lTrim(`${config.redisKeyPrefix}alerts`, -100, -1);
        }

        logger(alert ? 'WARN' : 'INFO', 'TELEMETRY_PERSISTED', {
          deviceId,
          type,
          value: storedValue,
          alert,
          thresholdC: type === 'temperature' ? threshold : undefined,
          redisKeys: [deviceKey, readingsKey],
        });
        return sendJson(response, 202, {
          accepted: true,
          persisted: true,
          deviceId,
          value: type === 'contact' ? storedValue : numericValue,
          type,
          room,
          unit,
          thresholdC: type === 'temperature' ? threshold : null,
          alert,
          alertRecord,
          redis: { deviceKey, readingsKey },
          message: alert ? 'temperature-threshold-exceeded' : 'telemetry-stored',
        });
      }

      if (method === 'GET' && url.pathname === '/api/v1/load') {
        const requestedDuration = Number(url.searchParams.get('durationMs') || 150);
        const durationMs = Number.isFinite(requestedDuration) ? Math.min(500, Math.max(1, requestedDuration)) : 150;
        const startedAt = performance.now();
        let counter = 0;
        let digest = '0';
        while (performance.now() - startedAt < durationMs) {
          digest = createHash('sha256').update(`${counter}:${digest}`).digest('hex');
          counter += 1;
        }
        return sendJson(response, 200, {
          completed: true,
          durationMs: Math.round(performance.now() - startedAt),
          iterations: counter,
          checksum: digest.slice(0, 16),
          pod: os.hostname(),
        });
      }

      return sendJson(response, 404, { error: 'Not found', path: url.pathname });
    } catch (error) {
      logger('ERROR', 'REQUEST_FAILED', { path: url.pathname, message: error.message });
      return sendJson(response, 503, { error: 'Storage operation failed', detail: 'Redis request could not be completed' });
    }
  };
}

function createServer(options = {}) {
  const config = options.config || loadConfig(options.env || process.env);
  const logger = options.logger || writeLog;
  const redisClient = options.redisClient || null;
  const state = { startedAt: Date.now(), shuttingDown: false, serverListening: false };
  const server = http.createServer(createRequestHandler(config, state, redisClient, logger));
  server.requestTimeout = 10000;
  server.headersTimeout = 12000;
  server.keepAliveTimeout = 5000;
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.on('listening', () => { state.serverListening = true; });
  server.on('close', () => { state.serverListening = false; });
  return { server, state, config, logger, redisClient };
}

async function closeRedis(redisClient, logger) {
  if (!redisClient || !redisClient.isOpen) return;
  try {
    await redisClient.quit();
  } catch (error) {
    logger('WARN', 'REDIS_CLOSE_FAILED', { message: error.message });
    try { redisClient.destroy(); } catch { /* ignore final socket cleanup errors */ }
  }
}

function createRedisClientForConfig(config) {
  // This project uses its own small RESP2 client, not node-redis.
  // Pass the connection options expected by RedisClient directly.
  return createClient({
    host: config.redisHost,
    port: config.redisPort,
    connectTimeout: 5000,
    password: config.redisPassword || '',
  });
}

function start() {
  const config = loadConfig();
  const redisClient = createRedisClientForConfig(config);
  redisClient.on('error', (error) => writeLog('WARN', 'REDIS_CLIENT_ERROR', { message: error.message }));
  redisClient.on('ready', () => writeLog('INFO', 'REDIS_READY', { host: config.redisHost, port: config.redisPort }));
  let stopping = false;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const reconnectLoop = async () => {
    while (!stopping) {
      try {
        if (!redisClient.isReady) {
          await redisClient.connect();
          writeLog('INFO', 'REDIS_CONNECTED', { host: config.redisHost, port: config.redisPort });
        }
        if (!stopping) await new Promise((resolve) => redisClient.once('close', resolve));
      } catch (error) {
        writeLog('WARN', 'REDIS_CONNECT_RETRY', { message: error.message });
        await delay(2000);
      }
    }
  };
  void reconnectLoop();

  const app = createServer({ config, redisClient });
  const { server, state, logger } = app;
  server.listen(config.port, '0.0.0.0', () => {
    logger('INFO', 'START', {
      service: config.serviceName,
      version: config.appVersion,
      STU_ID: config.studentId,
      STU_VARIANT: config.studentVariant,
      GITHUB_USERNAME: config.githubUsername,
      SLUG: `${config.studentId}-v${config.studentVariant}`,
      COURSE: config.course,
      NODE: process.version,
      PORT: config.port,
      ALERT_THRESHOLD_C: config.alertThresholdC,
      SMART_HOME_ZONE: config.smartHomeZone,
      REDIS_HOST: config.redisHost,
      REDIS_PORT: config.redisPort,
      REDIS_PASSWORD_CONFIGURED: Boolean(config.redisPassword),
      pod: os.hostname(),
    });
  });

  let shutdownStarted = false;
  const shutdown = (signal) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopping = true;
    state.shuttingDown = true;
    logger('INFO', 'SHUTDOWN', { signal, service: config.serviceName, pod: os.hostname() });
    const forceTimer = setTimeout(() => {
      logger('WARN', 'SHUTDOWN_TIMEOUT', { service: config.serviceName });
      server.closeAllConnections?.();
    }, 15000);
    forceTimer.unref();
    server.close(async () => {
      clearTimeout(forceTimer);
      await closeRedis(redisClient, logger);
      logger('INFO', 'STOPPED', { service: config.serviceName, signal });
      process.exitCode = 0;
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('uncaughtException', (error) => {
    logger('ERROR', 'UNCAUGHT_EXCEPTION', { message: error.message, stack: error.stack });
    shutdown('uncaughtException');
  });
}

if (require.main === module) {
  try { start(); }
  catch (error) {
    writeLog('ERROR', 'START_FAILED', { message: error.message });
    process.exitCode = 1;
  }
}

module.exports = { createServer, createRedisClientForConfig, loadConfig, readJson, getAlertThreshold };
