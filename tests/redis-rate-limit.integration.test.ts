import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { test } from 'node:test';
import { UPSTASH_PREAUTH_LIMIT_SCRIPT, UPSTASH_USAGE_LIMIT_SCRIPT } from '../api/ai-chat.ts';

const redisUrl = process.env.ACE_AI_TEST_REDIS_URL;
const integration = redisUrl ? test : test.skip;

function encode(value: string | number): string {
  const text = String(value);
  return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
}

function parseReply(buffer: Buffer, offset = 0): { value: unknown; next: number } | null {
  if (offset >= buffer.length) return null;
  const marker = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd < 0) return null;
  const line = buffer.toString('utf8', offset + 1, lineEnd);
  if (marker === ':') return { value: Number(line), next: lineEnd + 2 };
  if (marker === '+' || marker === '-') return { value: line, next: lineEnd + 2 };
  if (marker === '$') {
    const length = Number(line);
    if (length < 0) return { value: null, next: lineEnd + 2 };
    const end = lineEnd + 2 + length;
    if (buffer.length < end + 2) return null;
    return { value: buffer.toString('utf8', lineEnd + 2, end), next: end + 2 };
  }
  if (marker === '*') {
    const count = Number(line);
    if (count < 0) return { value: null, next: lineEnd + 2 };
    const values: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let index = 0; index < count; index += 1) {
      const item = parseReply(buffer, cursor);
      if (!item) return null;
      values.push(item.value);
      cursor = item.next;
    }
    return { value: values, next: cursor };
  }
  throw new Error(`Unsupported Redis response type: ${marker}`);
}

async function redisCommand(...parts: Array<string | number>): Promise<unknown> {
  if (!redisUrl) throw new Error('ACE_AI_TEST_REDIS_URL is required.');
  const url = new URL(redisUrl);
  if (url.protocol !== 'redis:') throw new Error('ACE_AI_TEST_REDIS_URL must use redis://.');
  const commands: Array<Array<string | number>> = [];
  if (url.password) commands.push(url.username ? ['AUTH', decodeURIComponent(url.username), decodeURIComponent(url.password)] : ['AUTH', decodeURIComponent(url.password)]);
  commands.push(parts);
  const socket = net.createConnection({ host: url.hostname, port: Number(url.port || 6379) });
  socket.setTimeout(5000);
  const result = await new Promise<unknown>((resolve, reject) => {
    let received = Buffer.alloc(0);
    let responseCount = 0;
    socket.once('error', reject);
    socket.once('timeout', () => reject(new Error('Redis integration connection timed out.')));
    socket.once('connect', () => {
      const payload = commands.map((command) => `*${command.length}\r\n${command.map(encode).join('')}`).join('');
      socket.write(payload);
    });
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      let offset = 0;
      const replies: unknown[] = [];
      while (offset < received.length) {
        const parsed = parseReply(received, offset);
        if (!parsed) break;
        replies.push(parsed.value);
        offset = parsed.next;
      }
      if (replies.length === commands.length) {
        socket.end();
        const err = replies.find((reply) => typeof reply === 'string' && String(reply).startsWith('ERR'));
        if (err) reject(new Error(String(err)));
        else resolve(replies[replies.length - 1]);
      }
      responseCount = replies.length;
      void responseCount;
    });
  });
  return result;
}

function usageKeys(prefix: string, user: string, day: string) {
  return [`${prefix}:rate:${user}`, `${prefix}:user-calls:${user}:${day}`, `${prefix}:user-chars:${user}:${day}`, `${prefix}:global-calls:${day}`, `${prefix}:global-chars:${day}`];
}

async function usage(prefix: string, user: string, day: string, limits: { perUser: number; global: number }, nowMs = Date.now()) {
  const keys = usageKeys(prefix, user, day);
  const args = [5, limits.perUser, 10000, limits.global, 100000, 12, 60, 86400, nowMs];
  return await redisCommand('EVAL', UPSTASH_USAGE_LIMIT_SCRIPT, keys.length, ...keys, ...args) as number[];
}

integration('Redis usage limiter preserves user isolation and enforces a shared global quota atomically', async () => {
  const prefix = `aceai:test:${randomUUID()}`;
  const day = '2099-01-01';
  try {
    const concurrent = await Promise.all(Array.from({ length: 20 }, () => usage(prefix, 'user-a', day, { perUser: 5, global: 7 })));
    assert.equal(concurrent.filter((result) => result[0] === 1).length, 5);
    const otherUser = await usage(prefix, 'user-b', day, { perUser: 5, global: 7 });
    assert.equal(otherUser[0], 1);
    const globalAtLimit = await usage(prefix, 'user-c', day, { perUser: 5, global: 7 });
    assert.equal(globalAtLimit[0], 1);
    const globalBlocked = await usage(prefix, 'user-d', day, { perUser: 5, global: 7 });
    assert.equal(globalBlocked[0], 0);
  } finally {
    await redisCommand('KEYS', `${prefix}:*`).then(async (keys) => {
      if (Array.isArray(keys) && keys.length) await redisCommand('DEL', ...keys as string[]);
    });
  }
});

integration('Redis daily keys roll over independently while enforcing per-user and global counters', async () => {
  const prefix = `aceai:test:${randomUUID()}`;
  try {
    assert.equal((await usage(prefix, 'user-a', '2099-01-01', { perUser: 1, global: 10 }, Date.UTC(2099, 0, 1)))[0], 1);
    assert.equal((await usage(prefix, 'user-a', '2099-01-01', { perUser: 1, global: 10 }, Date.UTC(2099, 0, 1) + 1000))[0], 0);
    assert.equal((await usage(prefix, 'user-a', '2099-01-02', { perUser: 1, global: 10 }, Date.UTC(2099, 0, 2)))[0], 1);
  } finally {
    const keys = await redisCommand('KEYS', `${prefix}:*`);
    if (Array.isArray(keys) && keys.length) await redisCommand('DEL', ...keys as string[]);
  }
});

integration('Redis pre-auth limiter applies one atomic shared window', async () => {
  const key = `aceai:test:${randomUUID()}`;
  try {
    const results = await Promise.all(Array.from({ length: 30 }, () => redisCommand('EVAL', UPSTASH_PREAUTH_LIMIT_SCRIPT, 1, key, 9, 60) as Promise<number[]>));
    assert.equal(results.filter((result) => result[0] === 1).length, 9);
    assert.equal((await redisCommand('GET', key)), '30');
  } finally {
    await redisCommand('DEL', key);
  }
});
