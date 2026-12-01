#!/usr/bin/env node
/**
 * Opt-in live check of the real ShopSphere Bank gateway (BANK_GATEWAY_MODE=real).
 * Skips (exit 0) in any other mode, so it is safe to run anywhere.
 *
 * Needs: this API running in real mode with dev routes on, the bank sandbox (API, hosted
 * checkout, Mailpit) up, and the bank's webhook endpoint pointed at this API's
 * /payments/webhooks/bank. Run from apps/api:
 *
 *   node --env-file=.env scripts/real-bank-live.mjs
 *
 * Flow: dev order -> initiate (bank order) -> pay with TEST_CARD_* through the bank's checkout
 * API -> OTP from Mailpit -> forward the bank's signed return redirect to verify, as the
 * storefront does (a tampered copy must be rejected first) -> wait for the payment.captured
 * webhook -> order PAID -> partial refund -> wait for the refund.processed webhook.
 *
 * The redirect must carry key_id (bank v1.1.1 signed redirect); set LIVE_ALLOW_LEGACY_REDIRECT=1
 * to accept a legacy one (confirmed server-side with GET /gateway/orders/{id}).
 *
 * Never prints keys, signatures, card data or the OTP.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const env = process.env;
if (env.BANK_GATEWAY_MODE !== 'real') {
  console.log('skip: BANK_GATEWAY_MODE is not "real"');
  process.exit(0);
}

const required = [
  'BANK_API_BASE_URL',
  'BANK_PUBLISHABLE_KEY',
  'TEST_CARD_NUMBER',
  'TEST_CARD_EXPIRY_MONTH',
  'TEST_CARD_EXPIRY_YEAR',
  'TEST_CARD_CVV',
  'TEST_OTP_MAILBOX',
  'TEST_OTP_MAILPIT_URL',
  'PAYMENT_INTERNAL_TOKEN',
  'DATABASE_URL',
];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`missing env: ${missing.join(', ')}`);
  process.exit(1);
}

const SHOP = (env.SHOP_API_URL ?? `http://localhost:${env.PORT ?? 4000}`).replace(/\/+$/, '');
const BANK = env.BANK_API_BASE_URL.replace(/\/+$/, '');
const RETURN_ORIGIN = (env.CORS_ORIGINS ?? 'http://localhost:3000').split(',')[0];
const AMOUNT = 49_900;
const REFUND = 10_000;
const CAPTURE_TIMEOUT_MS = Number(env.LIVE_CAPTURE_TIMEOUT_MS ?? 240_000);

const prisma = new PrismaClient();
const started = new Date();
const step = (msg) => console.log(`- ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  throw new Error(msg);
}

async function json(res, what) {
  const body = await res.json().catch(() => null);
  if (!res.ok) fail(`${what}: HTTP ${res.status} ${body?.code ?? body?.error?.code ?? ''}`);
  return body;
}

async function shop(method, path, body, headers = {}) {
  const res = await fetch(`${SHOP}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return json(res, `${method} ${path}`);
}

async function until(what, timeoutMs, fn) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await sleep(2_000);
  }
}

/** Minimal cookie jar for the bank's CSRF-protected checkout API. */
class Jar {
  cookies = new Map();
  take(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

async function bankCheckout(providerOrderId) {
  const jar = new Jar();
  const csrfRes = await fetch(`${BANK}/auth/csrf`);
  jar.take(csrfRes);
  await csrfRes.body?.cancel();
  const xsrf = jar.cookies.get('XSRF-TOKEN');
  if (!xsrf) fail('bank did not issue a CSRF cookie');
  const headers = () => ({
    'content-type': 'application/json',
    'x-xsrf-token': decodeURIComponent(xsrf),
    cookie: jar.header(),
  });

  const otpSince = new Date(Date.now() - 1_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const payRes = await fetch(`${BANK}/gateway/checkout/payments`, {
    method: 'POST',
    headers: { ...headers(), 'idempotency-key': `live-${randomUUID()}` },
    body: JSON.stringify({
      orderId: providerOrderId,
      key: env.BANK_PUBLISHABLE_KEY,
      card: {
        number: env.TEST_CARD_NUMBER,
        expiryMonth: Number(env.TEST_CARD_EXPIRY_MONTH),
        expiryYear: Number(env.TEST_CARD_EXPIRY_YEAR),
        cvv: env.TEST_CARD_CVV,
      },
    }),
  });
  jar.take(payRes);
  const pay = await json(payRes, 'bank card submit');
  const paymentId = pay.paymentId ?? fail('bank card submit returned no paymentId');
  step(`bank payment ${paymentId} ${pay.status}`);

  const mailpit = env.TEST_OTP_MAILPIT_URL.replace(/\/+$/, '');
  const query = encodeURIComponent(`to:${env.TEST_OTP_MAILBOX} after:${otpSince}`);
  const otp = await until('OTP mail', 30_000, async () => {
    const found = await fetch(`${mailpit}/api/v1/search?query=${query}`).then((r) => r.json());
    const id = found?.messages?.[0]?.ID;
    if (!id) return null;
    const msg = await fetch(`${mailpit}/api/v1/message/${id}`).then((r) => r.json());
    return /\b(\d{6})\b/.exec(msg?.Text ?? '')?.[1] ?? null;
  });
  step('OTP read from Mailpit');

  const otpRes = await fetch(`${BANK}/gateway/checkout/payments/${paymentId}/otp`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ otp }),
  });
  const verified = await json(otpRes, 'bank OTP verify');
  step(`3DS verify: ${verified.status}`);
  if (!verified.redirectUrl) fail('bank OTP verify returned no redirectUrl');
  return { paymentId, redirect: new URL(verified.redirectUrl, BANK) };
}

/** What the storefront's /checkout/result sends to verify, from the bank's redirect query. */
function verifyBody(redirect, signature) {
  const q = redirect.searchParams;
  const body = {
    provider: 'bank',
    providerOrderId: q.get('order_id') ?? '',
    signature: signature ?? q.get('signature') ?? '',
  };
  if (q.get('payment_id')) body.providerPaymentId = q.get('payment_id');
  if (q.get('status')) body.status = q.get('status');
  if (q.get('key_id')) body.keyId = q.get('key_id');
  return body;
}

async function webhookSeen(type, needle) {
  const rows = await prisma.webhookEvent.findMany({
    where: { provider: 'bank', eventType: type, receivedAt: { gte: started } },
    select: { payload: true, outcome: true },
  });
  return rows.find((r) => JSON.stringify(r.payload).includes(needle)) ?? null;
}

async function main() {
  const order = await shop('POST', '/payments/dev/orders', { amountPaise: AMOUNT });
  step(`shop order ${order.orderId} (${AMOUNT} paise)`);

  const init = await shop(
    'POST',
    `/payments/${order.orderId}/initiate`,
    { provider: 'bank', returnUrl: `${RETURN_ORIGIN}/checkout/result` },
    { 'idempotency-key': randomUUID() },
  );
  if (init.checkout?.kind !== 'redirect')
    fail('initiate did not return a hosted-checkout redirect');
  step(`bank order ${init.providerOrderId}, checkout ${new URL(init.checkout.url).origin}`);

  const { paymentId, redirect } = await bankCheckout(init.providerOrderId);
  const rq = redirect.searchParams;
  if (rq.get('order_id') !== init.providerOrderId || rq.get('payment_id') !== paymentId) {
    fail('bank redirect does not name this order and payment');
  }
  if (`${redirect.origin}${redirect.pathname}` !== `${RETURN_ORIGIN}/checkout/result`) {
    fail('bank redirect does not go to our returnUrl');
  }
  const signed = Boolean(rq.get('key_id'));
  step(
    `bank redirect status=${rq.get('status')}, ${signed ? 'signed (key_id present)' : 'legacy (no key_id)'}`,
  );
  if (!signed && env.LIVE_ALLOW_LEGACY_REDIRECT !== '1') {
    fail('bank redirect has no key_id: bank older than v1.1.1, or the key was issued before it');
  }

  if (signed) {
    // A tampered signature must be rejected and must not move the order.
    const sig = rq.get('signature') ?? '';
    const flipped = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    const bad = await fetch(`${SHOP}/payments/${order.orderId}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(verifyBody(redirect, flipped)),
    });
    const badBody = await bad.json().catch(() => null);
    if (bad.status !== 400 || badBody?.code !== 'SIGNATURE_INVALID') {
      fail(`tampered redirect: expected 400 SIGNATURE_INVALID, got ${bad.status} ${badBody?.code}`);
    }
    const untouched = await shop('GET', `/payments/${order.orderId}/status`);
    if (untouched.attempts.length !== 0) fail('tampered redirect recorded an attempt');
    step('tampered redirect rejected (SIGNATURE_INVALID), nothing recorded');
  }

  // What the storefront return page does: forward the redirect for verification.
  const confirmed = await shop('POST', `/payments/${order.orderId}/verify`, verifyBody(redirect));
  step(`return ${signed ? 'signature verified' : 'confirmed with the bank'} -> ${confirmed.state}`);
  if (!['PENDING', 'PAID'].includes(confirmed.state)) fail(`unexpected state ${confirmed.state}`);

  const captured = await until('payment.captured webhook', CAPTURE_TIMEOUT_MS, () =>
    webhookSeen('payment.captured', paymentId),
  );
  step(`payment.captured webhook -> ${captured.outcome}`);
  const paid = await shop('GET', `/payments/${order.orderId}/status`);
  if (paid.state !== 'PAID') fail(`order is ${paid.state}, expected PAID`);
  step('order PAID');

  const refund = await shop(
    'POST',
    `/payments/${order.orderId}/refunds`,
    { amountPaise: REFUND },
    { 'x-internal-token': env.PAYMENT_INTERNAL_TOKEN, 'idempotency-key': randomUUID() },
  );
  step(`partial refund ${REFUND} paise -> ${refund.status}`);
  if (!refund.providerRefundId) fail('refund has no bank refund id');

  const processed = await until('refund.processed webhook', 60_000, () =>
    webhookSeen('refund.processed', refund.providerRefundId),
  );
  step(`refund.processed webhook -> ${processed.outcome}`);
  const after = await shop('GET', `/payments/${order.orderId}/status`);
  const r = after.refunds.find((x) => x.providerRefundId === refund.providerRefundId);
  if (r?.status !== 'PROCESSED') fail(`refund is ${r?.status}, expected PROCESSED`);
  step('refund PROCESSED');
  console.log('PASS');
}

main()
  .catch((err) => {
    console.error(`FAIL: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
