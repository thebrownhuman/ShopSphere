import { BankPayoutClient, PayoutUnavailableError } from '../../settlement/bank-payout.client';
import { loadPaymentConfig } from '../payment.config';
import {
  BankWirePayment,
  mapBankPaymentStatus,
  RealBankProvider,
  toGatewayPayment,
  verifyBankSignature,
} from './real-bank.provider';
import { hmacSha256Hex } from './signature';

const SECRET = 'whsec_unit_test_secret';
const NOW_MS = 1_800_000_000_000;
const NOW_S = String(NOW_MS / 1000);

const sign = (body: Buffer, ts = NOW_S, secret = SECRET) =>
  hmacSha256Hex(secret, Buffer.concat([Buffer.from(`${ts}.`), body]));

function provider(overrides: Partial<ConstructorParameters<typeof RealBankProvider>[0]> = {}) {
  return new RealBankProvider({
    apiBaseUrl: 'http://bank.invalid/api/v1',
    checkoutBaseUrl: 'http://localhost:3100/checkout',
    keyId: 'key_unit',
    keySecret: 'secret_unit',
    publishableKey: 'pk_test_unit',
    webhookSecret: SECRET,
    now: () => NOW_MS,
    ...overrides,
  });
}

const wirePayment = (over: Partial<BankWirePayment> = {}): BankWirePayment => ({
  id: 'pay_1',
  orderId: 'order_1',
  status: 'CAPTURED',
  amount: { paise: 49_900, currency: 'INR' },
  captured: { paise: 49_900, currency: 'INR' },
  declineCode: null,
  ...over,
});

function event(type: string, data: Record<string, unknown>, id = 'evt_1') {
  return Buffer.from(JSON.stringify({ id, type, createdAt: '2027-01-15T08:00:00.000Z', data }));
}

const headersFor = (body: Buffer, ts = NOW_S, sig = `v1=${sign(body, ts)}`) => ({
  'bank-webhook-id': 'evt_hdr',
  'bank-webhook-timestamp': ts,
  'bank-signature': sig,
});

describe('verifyBankSignature', () => {
  const body = Buffer.from('{"id":"evt_1"}');

  it('accepts a valid v1 signature over "timestamp.body"', () => {
    expect(verifyBankSignature(SECRET, NOW_S, body, `v1=${sign(body)}`)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body and a different timestamp', () => {
    expect(verifyBankSignature(SECRET, NOW_S, body, `v1=${sign(body, NOW_S, 'whsec_x')}`)).toBe(
      false,
    );
    expect(
      verifyBankSignature(SECRET, NOW_S, Buffer.from('{"id":"evt_2"}'), `v1=${sign(body)}`),
    ).toBe(false);
    expect(verifyBankSignature(SECRET, '1', body, `v1=${sign(body)}`)).toBe(false);
  });

  it('accepts two v1 values (secret rotation) when either matches', () => {
    const old = sign(body, NOW_S, 'whsec_old');
    expect(verifyBankSignature(SECRET, NOW_S, body, `v1=${old},v1=${sign(body)}`)).toBe(true);
    expect(verifyBankSignature(SECRET, NOW_S, body, `v1=${sign(body)}, v1=${old}`)).toBe(true);
    expect(verifyBankSignature(SECRET, NOW_S, body, `v1=${old},v1=${old}`)).toBe(false);
  });

  it('ignores other schemes and garbage', () => {
    expect(verifyBankSignature(SECRET, NOW_S, body, `v0=${sign(body)}`)).toBe(false);
    expect(verifyBankSignature(SECRET, NOW_S, body, sign(body))).toBe(false);
    expect(verifyBankSignature(SECRET, NOW_S, body, 'v1=zz')).toBe(false);
    expect(verifyBankSignature(SECRET, NOW_S, body, undefined)).toBe(false);
  });
});

describe('RealBankProvider.verifyWebhook', () => {
  const captured = event('payment.captured', { payment: wirePayment() });

  it('normalises payment.captured and dedupes on Bank-Webhook-Id', () => {
    expect(provider().verifyWebhook(captured, headersFor(captured))).toEqual({
      eventId: 'evt_hdr',
      type: 'payment.captured',
      payment: {
        providerPaymentId: 'pay_1',
        providerOrderId: 'order_1',
        amountPaise: 49_900n,
        currency: 'INR',
        status: 'captured',
        method: 'card',
        errorReason: null,
      },
    });
  });

  it('falls back to the body id when the header is absent', () => {
    const headers: Record<string, string> = headersFor(captured);
    delete headers['bank-webhook-id'];
    expect(provider().verifyWebhook(captured, headers).eventId).toBe('evt_1');
  });

  it('rejects a stale or future timestamp even with a valid signature', () => {
    const p = provider();
    for (const ts of [String(NOW_MS / 1000 - 301), String(NOW_MS / 1000 + 301)]) {
      expect(() => p.verifyWebhook(captured, headersFor(captured, ts))).toThrow(
        expect.objectContaining({ code: 'WEBHOOK_SIGNATURE_INVALID', status: 401 }),
      );
    }
    // inside the window is fine
    const ts = String(NOW_MS / 1000 - 299);
    expect(p.verifyWebhook(captured, headersFor(captured, ts)).type).toBe('payment.captured');
  });

  it('rejects a missing timestamp and a bad signature', () => {
    const p = provider();
    expect(() => p.verifyWebhook(captured, { 'bank-signature': `v1=${sign(captured)}` })).toThrow(
      expect.objectContaining({ code: 'WEBHOOK_SIGNATURE_INVALID' }),
    );
    expect(() => p.verifyWebhook(captured, headersFor(captured, NOW_S, 'v1=00'))).toThrow(
      expect.objectContaining({ code: 'WEBHOOK_SIGNATURE_INVALID' }),
    );
  });

  it('takes the event type over the embedded status snapshot', () => {
    // payment.authorized delivered after the payment already captured: still an authorized event
    const body = event('payment.authorized', { payment: wirePayment({ status: 'CAPTURED' }) });
    const e = provider().verifyWebhook(body, headersFor(body));
    expect(e).toMatchObject({ type: 'payment.authorized', payment: { status: 'authorized' } });
  });

  it('maps payment.failed with the decline code', () => {
    const body = event('payment.failed', {
      payment: wirePayment({ status: 'FAILED', captured: null, declineCode: 'INSUFFICIENT_FUNDS' }),
    });
    expect(provider().verifyWebhook(body, headersFor(body))).toMatchObject({
      type: 'payment.failed',
      payment: { status: 'failed', errorReason: 'INSUFFICIENT_FUNDS', amountPaise: 49_900n },
    });
  });

  it('maps refund.processed and passes chargebacks through as other', () => {
    const refund = event('refund.processed', {
      payment: wirePayment({ status: 'PARTIALLY_REFUNDED' }),
      refund: {
        id: 'rfnd_1',
        paymentId: 'pay_1',
        status: 'PROCESSED',
        amount: { paise: 10_000, currency: 'INR' },
      },
    });
    expect(provider().verifyWebhook(refund, headersFor(refund))).toEqual({
      eventId: 'evt_hdr',
      type: 'refund.processed',
      refund: { providerRefundId: 'rfnd_1', providerPaymentId: 'pay_1', amountPaise: 10_000n },
    });
    const cb = event('chargeback.opened', { payment: wirePayment({ status: 'DISPUTED' }) });
    expect(provider().verifyWebhook(cb, headersFor(cb))).toEqual({
      eventId: 'evt_hdr',
      type: 'other',
      rawType: 'chargeback.opened',
    });
  });
});

describe('bank status mapping', () => {
  it.each([
    ['CREATED', 'created'],
    ['REQUIRES_OTP', 'created'],
    ['AUTHORIZED', 'authorized'],
    ['CAPTURED', 'captured'],
    ['PARTIALLY_REFUNDED', 'captured'],
    ['DISPUTED', 'captured'],
    ['REFUNDED', 'refunded'],
    ['FAILED', 'failed'],
    ['VOIDED', 'failed'],
    ['EXPIRED', 'failed'],
    ['SOMETHING_NEW', 'created'],
  ])('%s -> %s', (bank, ours) => {
    expect(mapBankPaymentStatus(bank)).toBe(ours);
  });

  it('uses the captured amount once captured, the authorised amount before', () => {
    expect(
      toGatewayPayment(wirePayment({ captured: { paise: 40_000, currency: 'INR' } })).amountPaise,
    ).toBe(40_000n);
    expect(
      toGatewayPayment(
        wirePayment({ status: 'AUTHORIZED', captured: { paise: 0, currency: 'INR' } }),
      ).amountPaise,
    ).toBe(49_900n);
  });
});

describe('real-mode config', () => {
  const full = {
    BANK_GATEWAY_MODE: 'real',
    BANK_API_BASE_URL: 'http://localhost:18080/api/v1',
    BANK_CHECKOUT_BASE_URL: 'http://localhost:3100/checkout',
    BANK_PUBLISHABLE_KEY: 'pk_test_x',
    BANK_KEY_ID: 'key_x',
    BANK_KEY_SECRET: 'sk_x',
    BANK_WEBHOOK_SECRET: 'whsec_x',
  };

  it('defaults to the simulator', () => {
    expect(loadPaymentConfig({}).realBank).toBeNull();
  });

  it('builds the real-bank config and refuses to fall back to simulator keys', () => {
    expect(loadPaymentConfig(full).realBank).toMatchObject({
      apiBaseUrl: full.BANK_API_BASE_URL,
      keyId: 'key_x',
      publishableKey: 'pk_test_x',
    });
    const noSecret: Record<string, string> = { ...full };
    delete noSecret.BANK_KEY_SECRET;
    expect(() => loadPaymentConfig(noSecret)).toThrow(/BANK_KEY_SECRET/);
  });

  it('never sends the real gateway key to the simulator payout API', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const client = new BankPayoutClient(loadPaymentConfig(full));
    await expect(
      client.payout({
        amountPaise: 100,
        reference: 'p_1',
        idempotencyKey: 'k_1',
        fundAccount: { name: 'S', accountNumber: '1', ifsc: 'HDFC0000001' },
      }),
    ).rejects.toBeInstanceOf(PayoutUnavailableError);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('checkout goes to the hosted page with the publishable key only', () => {
    const d = provider().checkout({
      providerOrderId: 'order_A1',
      amountPaise: 1n,
      currency: 'INR',
    });
    expect(d).toEqual({
      kind: 'redirect',
      url: 'http://localhost:3100/checkout/order_A1?key=pk_test_unit',
    });
  });
});
