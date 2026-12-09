'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, createRedisClientForConfig, loadConfig } = require('../server');


test('Redis client is configured with the StatefulSet host, port and Secret password', () => {
  const config = loadConfig({
    REDIS_HOST: 'smartdom-redis-0.smartdom-redis-hl.gitops32.svc.cluster.local',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: 'unit-test-secret',
  });
  const client = createRedisClientForConfig(config);
  assert.equal(client.host, 'smartdom-redis-0.smartdom-redis-hl.gitops32.svc.cluster.local');
  assert.equal(client.port, 6379);
  assert.equal(client.password, 'unit-test-secret');
  assert.equal(client.connectTimeout, 5000);
  client.destroy();
});

class FakeRedis {
  constructor(initial = {}) {
    this.isReady = true;
    this.hashes = new Map(Object.entries(initial.hashes || {}).map(([k, v]) => [k, { ...v }]));
    this.lists = new Map(Object.entries(initial.lists || {}).map(([k, v]) => [k, [...v]]));
    this.strings = new Map(Object.entries(initial.strings || {}));
  }
  async ping() { return 'PONG'; }
  async get(key) { return this.strings.has(key) ? this.strings.get(key) : null; }
  async set(key, value) { this.strings.set(key, String(value)); return 'OK'; }
  async hSet(key, fields) {
    const current = this.hashes.get(key) || {};
    for (const [field, value] of Object.entries(fields)) current[field] = String(value);
    this.hashes.set(key, current);
    return Object.keys(fields).length;
  }
  async hGetAll(key) { return { ...(this.hashes.get(key) || {}) }; }
  async rPush(key, value) {
    const current = this.lists.get(key) || [];
    current.push(String(value));
    this.lists.set(key, current);
    return current.length;
  }
  async lTrim(key, start, stop) {
    const current = this.lists.get(key) || [];
    const from = start < 0 ? Math.max(0, current.length + start) : start;
    const to = stop < 0 ? current.length + stop : stop;
    this.lists.set(key, current.slice(from, to + 1));
    return 'OK';
  }
  async lRange(key, start, stop) {
    const current = this.lists.get(key) || [];
    const from = start < 0 ? Math.max(0, current.length + start) : start;
    const to = stop < 0 ? current.length + stop : stop;
    return current.slice(from, to + 1);
  }
  async *scanIterator({ MATCH }) {
    const prefix = MATCH.replace('*', '');
    const keys = [...this.hashes.keys(), ...this.lists.keys(), ...this.strings.keys()];
    for (const key of keys) if (key.startsWith(prefix)) yield key;
  }
}

async function withServer(t, { env = {}, redisClient = new FakeRedis() } = {}) {
  const app = createServer({
    env: {
      PORT: '0',
      WARMUP_MS: '0',
      ALERT_THRESHOLD_C: '28',
      REDIS_HOST: 'redis.test',
      REDIS_PORT: '6379',
      REDIS_PASSWORD: 'test-only-secret',
      STU_ID: '230270',
      STU_VARIANT: '32',
      ...env,
    },
    redisClient,
    logger: () => {},
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => new Promise((resolve, reject) => {
    app.server.close((error) => error ? reject(error) : resolve());
  }));
  return { ...app, baseUrl, fakeRedis: redisClient };
}

test('liveness is process-local and readiness includes Redis', async (t) => {
  const redis = new FakeRedis();
  const { baseUrl } = await withServer(t, { redisClient: redis });
  assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 200);
  redis.isReady = false;
  assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 503);
});

test('status exposes Lab 6 Redis endpoint and student metadata without secret contents', async (t) => {
  const { baseUrl } = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/status`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.student.slug, '230270-v32');
  assert.equal(body.service, 'alerts');
  assert.equal(body.storage.engine, 'Redis');
  assert.equal(body.configuration.secretConfigured, true);
  assert.equal(JSON.stringify(body).includes('test-only-secret'), false);
});

test('devices and readings are read using the smartdom:* key format from Lab 6', async (t) => {
  const redis = new FakeRedis({
    hashes: {
      'smartdom:device:temperature-01': { room: 'living-room', type: 'temperature', unit: 'C', last_value: '21.5' },
      'smartdom:device:humidity-01': { room: 'bedroom', type: 'humidity', unit: '%', last_value: '46' },
    },
    lists: { 'smartdom:readings:temperature-01': ['20.8', '21.2', '21.5'] },
  });
  const { baseUrl } = await withServer(t, { redisClient: redis });
  const devices = await (await fetch(`${baseUrl}/api/v1/devices`)).json();
  assert.equal(devices.count, 2);
  assert.equal(devices.items[0].id, 'humidity-01');
  const readings = await (await fetch(`${baseUrl}/api/v1/readings/temperature-01`)).json();
  assert.deepEqual(readings.items, ['20.8', '21.2', '21.5']);
});

test('telemetry is persisted to Lab 6 hash and list keys', async (t) => {
  const redis = new FakeRedis({ strings: { 'smartdom:config:alert_threshold_c': '28' } });
  const { baseUrl } = await withServer(t, { redisClient: redis });
  const response = await fetch(`${baseUrl}/api/v1/telemetry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'temperature-01', temperatureC: 21.5, room: 'living-room' }),
  });
  const body = await response.json();
  assert.equal(response.status, 202);
  assert.equal(body.persisted, true);
  assert.equal(body.alert, false);
  assert.equal((await redis.hGetAll('smartdom:device:temperature-01')).last_value, '21.5');
  assert.deepEqual(await redis.lRange('smartdom:readings:temperature-01', 0, -1), ['21.5']);
});

test('temperature above stored Redis threshold creates a persistent alert', async (t) => {
  const redis = new FakeRedis({ strings: { 'smartdom:config:alert_threshold_c': '28' } });
  const { baseUrl } = await withServer(t, { redisClient: redis });
  const response = await fetch(`${baseUrl}/api/v1/telemetry`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'temperature-01', temperatureC: 31.5, room: 'living-room' }),
  });
  const result = await response.json();
  assert.equal(result.alert, true);
  assert.equal(result.thresholdC, 28);
  const alerts = await (await fetch(`${baseUrl}/api/v1/alerts`)).json();
  assert.equal(alerts.count, 1);
  assert.equal(alerts.items[0].deviceId, 'temperature-01');
});


test('Redis key prefix is configurable without changing the Lab 6 default schema', async (t) => {
  const redis = new FakeRedis({
    hashes: { 'building:device:temp-02': { room: 'kitchen', type: 'temperature', unit: 'C', last_value: '22' } },
    strings: { 'building:config:alert_threshold_c': '27' },
  });
  const { baseUrl } = await withServer(t, { env: { REDIS_KEY_PREFIX: 'building:' }, redisClient: redis });
  const devices = await (await fetch(`${baseUrl}/api/v1/devices`)).json();
  assert.equal(devices.count, 1);
  assert.equal(devices.items[0].id, 'temp-02');
  const response = await fetch(`${baseUrl}/api/v1/telemetry`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'temp-02', temperatureC: 31, room: 'kitchen' }),
  });
  assert.equal(response.status, 202);
  assert.equal((await redis.hGetAll('building:device:temp-02')).last_value, '31');
  assert.equal((await redis.lRange('building:alerts', 0, -1)).length, 1);
});

test('invalid telemetry is rejected without changing Redis', async (t) => {
  const redis = new FakeRedis();
  const { baseUrl } = await withServer(t, { redisClient: redis });
  const response = await fetch(`${baseUrl}/api/v1/telemetry`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: '../bad', temperatureC: 200 }),
  });
  assert.equal(response.status, 422);
  assert.equal(redis.hashes.size, 0);
});

test('warm-up keeps readiness false but liveness true', async (t) => {
  const { baseUrl } = await withServer(t, { env: { WARMUP_MS: '5000' } });
  assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 503);
});

test('load endpoint responds with bounded work details', async (t) => {
  const { baseUrl } = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/load?durationMs=5`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.completed, true);
  assert.ok(body.iterations > 0);
  assert.ok(body.durationMs <= 500);
});
