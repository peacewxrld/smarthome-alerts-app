'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { RedisClient, parseResp, encodeCommand } = require('../redis-client');

function bulk(value) {
  if (value === null) return Buffer.from('$-1\r\n');
  const data = Buffer.from(String(value));
  return Buffer.concat([Buffer.from(`$${data.length}\r\n`), data, Buffer.from('\r\n')]);
}
function array(values) {
  return Buffer.concat([Buffer.from(`*${values.length}\r\n`), ...values.map(bulk)]);
}

function parseRequest(buffer) {
  const parsed = parseResp(buffer);
  return parsed ? { args: parsed.value, next: parsed.next } : null;
}

test('RESP parser handles bulk strings, integer and arrays', () => {
  const packet = Buffer.concat([
    Buffer.from('*3\r\n$3\r\nGET\r\n$4\r\nkey1\r\n:42\r\n'),
  ]);
  const parsed = parseResp(packet);
  assert.deepEqual(parsed.value, ['GET', 'key1', 42]);
  assert.equal(parsed.next, packet.length);
  assert.equal(parseResp(Buffer.from('$4\r\nabc')), null, 'incomplete bulk string is buffered');
});

test('Redis RESP client authenticates and performs commands against a local test server', async (t) => {
  const hashes = new Map();
  const lists = new Map();
  let authenticated = false;
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        let parsed;
        try { parsed = parseRequest(buffer); } catch (error) { socket.destroy(error); return; }
        if (!parsed) return;
        buffer = buffer.subarray(parsed.next);
        const [command, ...args] = parsed.args;
        let response;
        switch (String(command).toUpperCase()) {
          case 'AUTH': authenticated = args[0] === 'lab6-secret'; response = Buffer.from(authenticated ? '+OK\r\n' : '-NOAUTH invalid password\r\n'); break;
          case 'PING': response = Buffer.from(authenticated ? '+PONG\r\n' : '-NOAUTH Authentication required\r\n'); break;
          case 'GET': response = bulk(args[0] === 'smartdom:config:alert_threshold_c' ? '28' : null); break;
          case 'HSET': {
            const key = args[0]; const fields = hashes.get(key) || {};
            for (let i = 1; i + 1 < args.length; i += 2) fields[args[i]] = args[i + 1];
            hashes.set(key, fields); response = Buffer.from(':1\r\n'); break;
          }
          case 'HGETALL': response = array(Object.entries(hashes.get(args[0]) || {}).flat()); break;
          case 'RPUSH': {
            const values = lists.get(args[0]) || []; values.push(args[1]); lists.set(args[0], values);
            response = Buffer.from(`:${values.length}\r\n`); break;
          }
          case 'LRANGE': response = array(lists.get(args[0]) || []); break;
          case 'QUIT': response = Buffer.from('+OK\r\n'); break;
          default: response = Buffer.from(`-ERR unsupported ${command}\r\n`);
        }
        socket.write(response);
        if (String(command).toUpperCase() === 'QUIT') socket.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const client = new RedisClient({ host: '127.0.0.1', port: server.address().port, password: 'lab6-secret' });
  client.on('error', () => {});
  await client.connect();
  assert.equal(client.isReady, true);
  assert.equal(await client.ping(), 'PONG');
  assert.equal(await client.get('smartdom:config:alert_threshold_c'), '28');
  await client.hSet('smartdom:device:temperature-01', { room: 'living-room', last_value: '21.5' });
  assert.deepEqual(await client.hGetAll('smartdom:device:temperature-01'), { room: 'living-room', last_value: '21.5' });
  await client.rPush('smartdom:readings:temperature-01', '21.5');
  assert.deepEqual(await client.lRange('smartdom:readings:temperature-01', 0, -1), ['21.5']);
  await client.quit();
  assert.equal(client.isReady, false);
});

test('RESP command encoder uses UTF-8 byte lengths', () => {
  const packet = encodeCommand(['SET', 'ключ', 'значение']);
  assert.match(packet.toString('utf8'), /^\*3\r\n\$3\r\nSET\r\n\$8\r\nключ\r\n\$16\r\nзначение\r\n$/);
});
