import { createServer, IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StubOrderSource } from '../orders/payable-order-source';
import { loadPaymentConfig } from '../payment.config';
import { PaymentService } from '../payment.service';
import { InMemoryPaymentRepository } from '../testing/in-memory-payment.repository';
import { ProviderRegistry } from './provider.registry';
import type { BankWirePayment } from './real-bank.provider';
import { hmacSha256Hex } from './signature';

/**
 * Contract tests: the real-bank adapter + PaymentService against a mocked HTTP bank that speaks
 * the gateway's wire format (paths, Basic auth, Idempotency-Key, {paise,currency} money).
 */

const KEY_ID = 'key_contract';
const KEY_SECRET = 'sk_contract_secret_value';
const WEBHOOK_SECRET = 'whsec_contract';

interface Recorded {
  method: string;
  path: string;
  auth: string | undefined;
  idempotencyKey: string | undefined;
  body: unknown;
}

class MockBank {
  server!: Server;
  url = '';
  requests: Recorded[] = [];
  orders = new Map<string, { id: string; amount: number; returnUrl: string }>();
  payments = new Map<string, BankWirePayment>();
  refunds = 0;
  failNext: number | null = null;

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  pay(orderId: string, id: string, status: string, paise?: number) {
    const amount = paise ?? this.orders.get(orderId)?.amount ?? 0;
    const capturedStates = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'];
    const p: BankWirePayment = {
      id,
      orderId,
      status,
      amount: { paise: amount, currency: 'INR' },
      captured: { paise: capturedStates.includes(status) ? amount : 0, currency: 'INR' },
      declineCode: status === 'FAILED' ? 'DECLINED' : null,
    };
    this.payments.set(id, p);
    return p;
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const path = (req.url ?? '').replace(/^\/api\/v1/, '');
    const rec: Recorded = {
      method: req.method ?? '',
      path,
      auth: req.headers.authorization,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      body: raw ? JSON.parse(raw) : undefined,
    };
    this.requests.push(rec);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const expectedAuth = `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`;
    if (rec.auth !== expectedAuth) return send(401, { code: 'UNAUTHORIZED' });
    if (this.failNext) {
      const status = this.failNext;
      this.failNext = null;
      return send(status, { code: 'GATEWAY_ERROR', message: 'nope' });
    }
    if (req.method === 'POST' && !rec.idempotencyKey) {
      return send(400, { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    let m: RegExpMatchArray | null;
    if (req.method === 'POST' && path === '/gateway/orders') {
      const b = rec.body as { amount: { paise: number }; returnUrl: string };
      const id = `order_${this.orders.size + 1}`;
      this.orders.set(id, { id, amount: b.amount.paise, returnUrl: b.returnUrl });
      return send(201, {
        id,
        status: 'CREATED',
        amount: { paise: b.amount.paise, currency: 'INR' },
        checkoutUrl: `/checkout/${id}`,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      });
    }
    if ((m = path.match(/^\/gateway\/orders\/([^/]+)\/payments$/)) && req.method === 'GET') {
      return send(
        200,
        [...this.payments.values()].filter((p) => p.orderId === decodeURIComponent(m![1])),
      );
    }
    if ((m = path.match(/^\/gateway\/payments\/([^/]+)$/)) && req.method === 'GET') {
      const p = this.payments.get(decodeURIComponent(m[1]));
      return p ? send(200, p) : send(404, { code: 'NOT_FOUND' });
    }
    if ((m = path.match(/^\/gateway\/payments\/([^/]+)\/capture$/)) && req.method === 'POST') {
      const p = this.payments.get(decodeURIComponent(m[1]));
      if (!p || p.status !== 'AUTHORIZED') return send(409, { code: 'INVALID_STATE' });
      p.status = 'CAPTURED';
      p.captured = { ...p.amount };
      return send(200, p);
    }
    if ((m = path.match(/^\/gateway\/payments\/([^/]+)\/refunds$/)) && req.method === 'POST') {
      const p = this.payments.get(decodeURIComponent(m[1]));
      if (!p) return send(404, { code: 'NOT_FOUND' });
      this.refunds += 1;
      const b = rec.body as { amount: { paise: number } };
      return send(201, {
        id: `rfnd_${this.refunds}`,
        paymentId: p.id,
        status: 'PROCESSED',
        amount: { paise: b.amount.paise, currency: 'INR' },
      });
    }
    return send(404, { code: 'NO_ROUTE' });
  }
}

function webhook(type: string, data: Record<string, unknown>, id: string) {
  const body = Buffer.from(JSON.stringify({ id, type, createdAt: new Date().toISOString(), data }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = hmacSha256Hex(WEBHOOK_SECRET, Buffer.concat([Buffer.from(`${ts}.`), body]));
  return {
    body,
    headers: {
      'bank-webhook-id': id,
      'bank-webhook-timestamp': ts,
      'bank-signature': `v1=${sig}`,
    },
  };
}

describe('real ShopSphere Bank (contract, mocked HTTP bank)', () => {
  const bank = new MockBank();
  let repo: InMemoryPaymentRepository;
  let orders: StubOrderSource;
  let svc: PaymentService;
  const RETURN = 'http://localhost:3000/checkout/result?orderId=ord1&provider=bank';

  const send = (w: ReturnType<typeof webhook>) => svc.handleWebhook('bank', w.body, w.headers);
  const initiate = (orderId = 'ord1', key = 'k1') => svc.initiate(orderId, 'bank', key, RETURN);

  beforeAll(() => bank.start());
  afterAll(() => bank.stop());

  beforeEach(() => {
    bank.requests = [];
    bank.orders.clear();
    bank.payments.clear();
    bank.refunds = 0;
    repo = new InMemoryPaymentRepository();
    orders = new StubOrderSource();
    orders.register('ord1', 49_900n);
    const cfg = loadPaymentConfig({
      BANK_GATEWAY_MODE: 'real',
      BANK_API_BASE_URL: bank.url,
      BANK_CHECKOUT_BASE_URL: 'http://localhost:3100/checkout',
      BANK_PUBLISHABLE_KEY: 'pk_test_contract',
      BANK_KEY_ID: KEY_ID,
      BANK_KEY_SECRET: KEY_SECRET,
      BANK_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    svc = new PaymentService(repo, new ProviderRegistry(cfg), orders);
  });

  it('creates the gateway order with paise money, returnUrl, AUTOMATIC capture and an idempotency key', async () => {
    const res = await initiate();
    expect(bank.requests).toHaveLength(1);
    expect(bank.requests[0]).toMatchObject({
      method: 'POST',
      path: '/gateway/orders',
      idempotencyKey: 'ord1:bank:k1',
      body: {
        amount: { paise: 49_900, currency: 'INR' },
        receipt: 'ord1',
        notes: { shop_order_id: 'ord1' },
        captureMode: 'AUTOMATIC',
        returnUrl: RETURN,
      },
    });
    expect(res).toMatchObject({
      provider: 'bank',
      providerOrderId: 'order_1',
      amountPaise: 49_900,
    });
    expect(res.checkout).toEqual({
      kind: 'redirect',
      url: 'http://localhost:3100/checkout/order_1?key=pk_test_contract',
    });
    // reopening checkout reuses the bank order
    await initiate('ord1', 'k2');
    expect(bank.orders.size).toBe(1);
  });

  it('return redirect: AUTHORIZED is pending until the capture webhook, then PAID once', async () => {
    await initiate();
    bank.pay('order_1', 'pay_1', 'AUTHORIZED');
    const afterReturn = await svc.verifyReturn('ord1', {
      provider: 'bank',
      providerOrderId: 'order_1',
      providerPaymentId: 'pay_1',
      signature: 'opaque-bank-signature',
    });
    expect(afterReturn.state).toBe('PENDING');
    expect(bank.requests.at(-1)).toMatchObject({ method: 'GET', path: '/gateway/payments/pay_1' });

    const p = bank.pay('order_1', 'pay_1', 'CAPTURED');
    const captured = webhook('payment.captured', { payment: p }, 'evt_cap');
    expect(await send(captured)).toEqual({ eventId: 'evt_cap', outcome: 'CAPTURED' });
    expect(await send(captured)).toEqual({ eventId: 'evt_cap', outcome: 'DUPLICATE_EVENT' });
    // a late, unordered authorized event never undoes the capture
    const late = webhook('payment.authorized', { payment: p }, 'evt_auth');
    expect((await send(late)).outcome).toBe('IGNORED_STALE');
    expect((await svc.status('ord1')).state).toBe('PAID');
    expect(repo.state.outbox.filter((e) => e.eventType === 'payment.captured')).toHaveLength(1);
  });

  it('return redirect for an already-captured payment marks the order paid; the webhook is then a no-op', async () => {
    await initiate();
    const p = bank.pay('order_1', 'pay_1', 'CAPTURED');
    const s = await svc.verifyReturn('ord1', {
      provider: 'bank',
      providerOrderId: 'order_1',
      providerPaymentId: 'pay_1',
      signature: '',
    });
    expect(s.state).toBe('PAID');
    expect((await send(webhook('payment.captured', { payment: p }, 'evt_x'))).outcome).toBe(
      'ALREADY_APPLIED',
    );
  });

  it('rejects a redirect whose payment belongs to another bank order', async () => {
    await initiate();
    bank.pay('order_other', 'pay_9', 'CAPTURED', 49_900);
    await expect(
      svc.verifyReturn('ord1', {
        provider: 'bank',
        providerOrderId: 'order_1',
        providerPaymentId: 'pay_9',
        signature: '',
      }),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    expect((await svc.status('ord1')).state).toBe('UNPAID');
  });

  it('failed payment -> FAILED, a later capture still wins', async () => {
    await initiate();
    const failed = bank.pay('order_1', 'pay_1', 'FAILED');
    expect((await send(webhook('payment.failed', { payment: failed }, 'evt_f'))).outcome).toBe(
      'FAILED',
    );
    expect((await svc.status('ord1')).state).toBe('FAILED');
    const ok = bank.pay('order_1', 'pay_2', 'CAPTURED');
    expect((await send(webhook('payment.captured', { payment: ok }, 'evt_c'))).outcome).toBe(
      'CAPTURED',
    );
    expect((await svc.status('ord1')).state).toBe('PAID');
  });

  it('first capture wins: a second captured payment is refunded through /refunds', async () => {
    await initiate();
    const a = bank.pay('order_1', 'pay_1', 'CAPTURED');
    const b = bank.pay('order_1', 'pay_2', 'CAPTURED');
    await send(webhook('payment.captured', { payment: a }, 'evt_a'));
    expect((await send(webhook('payment.captured', { payment: b }, 'evt_b'))).outcome).toBe(
      'DUPLICATE_REFUNDED',
    );
    const refundCall = bank.requests.find((r) => r.path === '/gateway/payments/pay_2/refunds');
    expect(refundCall).toMatchObject({
      method: 'POST',
      body: { amount: { paise: 49_900, currency: 'INR' } },
      idempotencyKey: expect.stringMatching(/^refund_/),
    });
  });

  it('partial refund -> PROCESSED; refund.processed webhook is idempotent', async () => {
    await initiate();
    const p = bank.pay('order_1', 'pay_1', 'CAPTURED');
    await send(webhook('payment.captured', { payment: p }, 'evt_cap'));
    const refund = await svc.requestRefund('ord1', 10_000n);
    expect(refund).toMatchObject({
      providerRefundId: 'rfnd_1',
      amountPaise: 10_000,
      status: 'PROCESSED',
    });

    const done = webhook(
      'refund.processed',
      {
        payment: { ...p, status: 'PARTIALLY_REFUNDED' },
        refund: {
          id: 'rfnd_1',
          paymentId: 'pay_1',
          status: 'PROCESSED',
          amount: { paise: 10_000, currency: 'INR' },
        },
      },
      'evt_r',
    );
    expect((await send(done)).outcome).toBe('REFUND_UPDATED');
    expect((await send(done)).outcome).toBe('DUPLICATE_EVENT');
    await expect(svc.requestRefund('ord1', 40_000n)).rejects.toMatchObject({
      code: 'REFUND_EXCEEDS_CAPTURE',
    });
  });

  it('reconciliation applies bank state but leaves capture to the bank job', async () => {
    await initiate();
    bank.pay('order_1', 'pay_1', 'AUTHORIZED');
    const first = await svc.reconcile();
    expect(first).toMatchObject({ checked: 1, applied: 1, captureRequested: 0, errors: 0 });
    expect(bank.requests.some((r) => r.path.endsWith('/capture'))).toBe(false);

    bank.pay('order_1', 'pay_1', 'CAPTURED');
    await svc.reconcile();
    expect((await svc.status('ord1')).state).toBe('PAID');
  });

  it('bank errors surface as PROVIDER_ERROR without leaking our secret', async () => {
    bank.failNext = 422;
    const err = await initiate().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_ERROR', details: { status: 422 } });
    expect(JSON.stringify(err)).not.toContain(KEY_SECRET);
  });

  it('rejects a webhook signed with another secret', async () => {
    await initiate();
    const w = webhook(
      'payment.captured',
      { payment: bank.pay('order_1', 'pay_1', 'CAPTURED') },
      'e',
    );
    const forged = { ...w, body: Buffer.from(w.body.toString().replace('49900', '1')) };
    await expect(send(forged)).rejects.toMatchObject({ code: 'WEBHOOK_SIGNATURE_INVALID' });
    expect((await svc.status('ord1')).state).toBe('UNPAID');
  });
});
