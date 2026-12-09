'use strict';

const net = require('node:net');
const { EventEmitter } = require('node:events');

function findCrlf(buffer, start) {
  return buffer.indexOf('\r\n', start, 'ascii');
}

function parseResp(buffer, offset = 0) {
  if (offset >= buffer.length) return null;
  const marker = String.fromCharCode(buffer[offset]);
  const lineEnd = findCrlf(buffer, offset + 1);
  if (lineEnd < 0) return null;
  const header = buffer.toString('utf8', offset + 1, lineEnd);
  const bodyStart = lineEnd + 2;

  if (marker === '+') return { value: header, next: bodyStart };
  if (marker === '-') return { value: new Error(header), next: bodyStart };
  if (marker === ':') {
    const value = Number(header);
    if (!Number.isSafeInteger(value)) throw new Error('Invalid RESP integer');
    return { value, next: bodyStart };
  }
  if (marker === '$') {
    const length = Number(header);
    if (!Number.isInteger(length) || length < -1) throw new Error('Invalid RESP bulk length');
    if (length === -1) return { value: null, next: bodyStart };
    const end = bodyStart + length;
    if (buffer.length < end + 2) return null;
    if (buffer.toString('ascii', end, end + 2) !== '\r\n') throw new Error('Invalid RESP bulk terminator');
    return { value: buffer.toString('utf8', bodyStart, end), next: end + 2 };
  }
  if (marker === '*') {
    const count = Number(header);
    if (!Number.isInteger(count) || count < -1) throw new Error('Invalid RESP array length');
    if (count === -1) return { value: null, next: bodyStart };
    const values = [];
    let cursor = bodyStart;
    for (let index = 0; index < count; index += 1) {
      const item = parseResp(buffer, cursor);
      if (!item) return null;
      values.push(item.value);
      cursor = item.next;
    }
    return { value: values, next: cursor };
  }
  throw new Error(`Unsupported RESP marker: ${marker}`);
}

function encodeCommand(args) {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const value = Buffer.from(String(arg), 'utf8');
    parts.push(`$${value.length}\r\n`, value, '\r\n');
  }
  return Buffer.concat(parts.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part)));
}

class RedisClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 6379, password = '', connectTimeout = 5000 } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.password = password;
    this.connectTimeout = connectTimeout;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.isOpen = false;
    this.isReady = false;
  }

  async connect() {
    if (this.isReady) return this;
    if (this.isOpen) throw new Error('Redis connection is already opening');

    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    this.isOpen = true;
    this.buffer = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => {
      this.isReady = false;
      this.emit('error', error);
      this.#rejectPending(error);
    });
    socket.on('close', () => {
      this.isReady = false;
      this.isOpen = false;
      this.#rejectPending(new Error('Redis connection closed'));
      this.emit('close');
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Redis connection timed out after ${this.connectTimeout} ms`)), this.connectTimeout);
        timer.unref();
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', (error) => { clearTimeout(timer); reject(error); });
      });
      if (this.password) await this.#send(['AUTH', this.password]);
      this.isReady = true;
      this.emit('ready');
      return this;
    } catch (error) {
      this.isReady = false;
      this.isOpen = false;
      socket.destroy();
      throw error;
    }
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length) {
      let parsed;
      try { parsed = parseResp(this.buffer); }
      catch (error) {
        this.#rejectPending(error);
        this.socket?.destroy(error);
        return;
      }
      if (!parsed) return;
      this.buffer = this.buffer.subarray(parsed.next);
      const pending = this.pending.shift();
      if (!pending) {
        this.emit('error', new Error('Redis returned an unsolicited response'));
        continue;
      }
      if (parsed.value instanceof Error) pending.reject(parsed.value);
      else pending.resolve(parsed.value);
    }
  }

  #rejectPending(error) {
    while (this.pending.length) this.pending.shift().reject(error);
  }

  #send(args) {
    if (!this.isOpen || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('Redis connection is not open'));
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(encodeCommand(args), (error) => {
        if (error) {
          const index = this.pending.findIndex((entry) => entry.resolve === resolve);
          if (index >= 0) this.pending.splice(index, 1);
          reject(error);
        }
      });
    });
  }

  command(...args) {
    if (!this.isReady) return Promise.reject(new Error('Redis client is not ready'));
    return this.#send(args);
  }

  async ping() { return this.command('PING'); }
  async get(key) { return this.command('GET', key); }
  async set(key, value) { return this.command('SET', key, value); }
  async hSet(key, fields) {
    const args = ['HSET', key];
    for (const [field, value] of Object.entries(fields)) args.push(field, value);
    return this.command(...args);
  }
  async hGetAll(key) {
    const flat = await this.command('HGETALL', key);
    const result = {};
    if (Array.isArray(flat)) {
      for (let index = 0; index + 1 < flat.length; index += 2) result[flat[index]] = flat[index + 1];
    }
    return result;
  }
  async rPush(key, value) { return this.command('RPUSH', key, value); }
  async lTrim(key, start, stop) { return this.command('LTRIM', key, start, stop); }
  async lRange(key, start, stop) { return this.command('LRANGE', key, start, stop); }

  async *scanIterator({ MATCH = '*', COUNT = 100 } = {}) {
    let cursor = '0';
    do {
      const result = await this.command('SCAN', cursor, 'MATCH', MATCH, 'COUNT', COUNT);
      cursor = String(result[0]);
      for (const key of result[1] || []) yield key;
    } while (cursor !== '0');
  }

  async quit() {
    if (!this.isOpen) return 'OK';
    let result = 'OK';
    if (this.isReady) {
      try { result = await this.#send(['QUIT']); }
      finally { this.isReady = false; }
    }
    this.socket?.end();
    this.isOpen = false;
    return result;
  }

  destroy() {
    this.isReady = false;
    this.isOpen = false;
    this.socket?.destroy();
  }
}

function createClient(options) {
  return new RedisClient(options);
}

module.exports = { RedisClient, createClient, parseResp, encodeCommand };
