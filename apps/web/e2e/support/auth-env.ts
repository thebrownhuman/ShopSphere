import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { MAILPIT_URL, REDIS_URL } from '../../playwright.config';

interface RedisClient {
  connect(): Promise<void>;
  scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
  del(...keys: string[]): Promise<number>;
  disconnect(): void;
}

// ioredis is an API dependency; the web package doesn't carry its own copy.
const Redis = require(
  require.resolve('ioredis', { paths: [path.resolve(__dirname, '../../../api')] }),
) as new (url: string, opts: object) => RedisClient;

/**
 * Clears the API's per-IP rate-limit windows in the E2E Redis db. Every test signs in from the
 * same IP and the E2E Redis outlives a run, so `/auth/otp/request` (10 per 15 min) runs dry after a
 * few journeys or one `--repeat-each`. The limiter itself is covered by API tests.
 */
export async function resetRateLimits(): Promise<void> {
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'rl:*', 'COUNT', 500);
      if (keys.length) await redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  } finally {
    redis.disconnect();
  }
}

/** Unique per test: `Date.now()` alone collides when repeats run in parallel workers. */
export const uniqueEmail = (prefix: string) =>
  `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;

/** Poll Mailpit (where the dev notification provider delivers OTPs) for the latest code. */
export async function latestOtp(request: APIRequestContext, to: string): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const res = await request.get(`${MAILPIT_URL}/api/v1/search`, {
      params: { query: `to:"${to}"`, limit: '1' },
    });
    const body = (await res.json()) as { messages?: { Subject: string }[] };
    const match = body.messages?.[0]?.Subject.match(/^(\d{6})\b/);
    if (match) return match[1];
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no OTP mail for ${to}`);
}
