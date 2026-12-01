import { HttpStatus } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error';
import type {
  CheckoutDescriptor,
  CreateGatewayOrderInput,
  GatewayOrder,
  GatewayPayment,
  GatewayPaymentStatus,
  GatewayRefund,
  NormalizedEvent,
  PaymentProvider,
} from './payment-provider';
import { hmacSha256Hex, signaturesMatch } from './signature';

export interface RealBankConfig {
  /** e.g. http://localhost:18080/api/v1 (the `/gateway` prefix is added here). */
  apiBaseUrl: string;
  /** Hosted checkout, e.g. http://localhost:3100/checkout; shopper goes to `/{orderId}?key=…`. */
  checkoutBaseUrl: string;
  keyId: string;
  keySecret: string;
  publishableKey: string;
  webhookSecret: string;
  /** Webhooks whose timestamp is further than this from now are rejected (replay window). */
  webhookToleranceSec?: number;
  /** Clock in ms; injectable for tests. */
  now?: () => number;
}

interface Money {
  paise: number;
  currency: string;
}

/** Bank `PaymentJson` (REST) and the `data.payment` object of webhooks share these fields. */
export interface BankWirePayment {
  id: string;
  orderId: string;
  status: string;
  amount: Money;
  captured?: Money | null;
  declineCode?: string | null;
}

interface BankWireOrder {
  id: string;
  status: string;
  amount: Money;
}

interface BankWireRefund {
  id: string;
  paymentId: string;
  status: string;
  amount: Money;
}

interface BankWebhook {
  id?: string;
  type?: string;
  createdAt?: string;
  data?: { payment?: BankWirePayment; refund?: BankWireRefund };
}

type Headers = Record<string, string | string[] | undefined>;

const header = (headers: Headers, name: string) => {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

const DEFAULT_TOLERANCE_SEC = 5 * 60;

/**
 * Bank payment states -> our gateway states. Anything that captured money (including a partial
 * refund or an open chargeback) is "captured": first-capture-wins needs to see it. Payments that
 * never moved money (declined, voided authorisation, expired) are "failed".
 */
export function mapBankPaymentStatus(status: string): GatewayPaymentStatus {
  switch (status) {
    case 'AUTHORIZED':
      return 'authorized';
    case 'CAPTURED':
    case 'PARTIALLY_REFUNDED':
    case 'DISPUTED':
      return 'captured';
    case 'REFUNDED':
      return 'refunded';
    case 'FAILED':
    case 'VOIDED':
    case 'EXPIRED':
      return 'failed';
    default: // CREATED, REQUIRES_OTP, or a state we do not know yet: nothing to act on
      return 'created';
  }
}

export function toGatewayPayment(p: BankWirePayment): GatewayPayment {
  const status = mapBankPaymentStatus(p.status);
  // Once captured, the captured amount is what was charged (AUTOMATIC capture = full amount).
  const capturedPaise = p.captured?.paise ?? 0;
  const amount =
    (status === 'captured' || status === 'refunded') && capturedPaise > 0
      ? capturedPaise
      : p.amount.paise;
  return {
    providerPaymentId: p.id,
    providerOrderId: p.orderId,
    amountPaise: BigInt(amount),
    currency: p.amount.currency,
    status,
    method: 'card',
    errorReason: p.declineCode ?? null,
  };
}

/**
 * Bank `Bank-Signature` header: one or more `v1=<hex>` values (two while the merchant rotates its
 * webhook secret), comma or space separated. Valid if any v1 value matches
 * HMAC-SHA256(secret, `${timestamp}.${rawBody}`), compared in constant time.
 */
export function verifyBankSignature(
  secret: string,
  timestamp: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader) return false;
  const expected = hmacSha256Hex(secret, Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]));
  let ok = false;
  for (const part of signatureHeader.split(/[\s,]+/)) {
    // no early return: every candidate is compared so timing does not reveal which one matched
    if (part.startsWith('v1=') && signaturesMatch(expected, part.slice(3))) ok = true;
  }
  return ok;
}

/**
 * ShopSphere Bank, the real one: the user's bank gateway (separate Java service), selected with
 * BANK_GATEWAY_MODE=real. Unlike apps/bank-sim it does not mirror Razorpay:
 * - money is `{paise, currency}`, orders carry `returnUrl` and capture mode up front;
 * - the return redirect is signed with a bank-internal key we cannot check, so the redirect is
 *   only a hint and is confirmed with an authenticated GET (see confirmRedirect);
 * - webhooks are signed over `timestamp.body` with a replay window (verifyWebhook);
 * - capture is AUTOMATIC: a bank job captures about a minute after authorisation.
 */
export class RealBankProvider implements PaymentProvider {
  readonly name = 'bank' as const;
  readonly autoCapture = true;
  private readonly tolerance: number;
  private readonly now: () => number;

  constructor(private readonly cfg: RealBankConfig) {
    this.tolerance = cfg.webhookToleranceSec ?? DEFAULT_TOLERANCE_SEC;
    this.now = cfg.now ?? Date.now;
  }

  async createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrder> {
    if (!input.returnUrl) {
      throw new AppError('PROVIDER_ERROR', 'bank needs a returnUrl', HttpStatus.BAD_GATEWAY);
    }
    const body = await this.call<BankWireOrder>(
      'POST',
      '/orders',
      {
        amount: { paise: Number(input.amountPaise), currency: input.currency },
        receipt: input.receipt.slice(0, 40),
        notes: { shop_order_id: input.receipt },
        captureMode: 'AUTOMATIC',
        returnUrl: input.returnUrl,
      },
      input.idempotencyKey,
    );
    return {
      providerOrderId: body.id,
      amountPaise: BigInt(body.amount.paise),
      currency: body.amount.currency,
    };
  }

  checkout(order: GatewayOrder): CheckoutDescriptor {
    const base = this.cfg.checkoutBaseUrl.replace(/\/+$/, '');
    const url = new URL(`${base}/${encodeURIComponent(order.providerOrderId)}`);
    url.searchParams.set('key', this.cfg.publishableKey);
    return { kind: 'redirect', url: url.toString() };
  }

  /** The bank signs redirects with a key it never shares: nothing we can verify. */
  verifySignature(): boolean {
    return false;
  }

  /**
   * Server-side confirmation of a return redirect: fetches the payment with our API key and
   * checks it belongs to the order the redirect claimed. Returns null if it does not.
   */
  async confirmRedirect(input: {
    providerOrderId: string;
    providerPaymentId: string;
  }): Promise<GatewayPayment | null> {
    const p = await this.call<BankWirePayment>(
      'GET',
      `/payments/${encodeURIComponent(input.providerPaymentId)}`,
    );
    return p.orderId === input.providerOrderId ? toGatewayPayment(p) : null;
  }

  verifyWebhook(rawBody: Buffer, headers: Headers): NormalizedEvent {
    const ts = header(headers, 'bank-webhook-timestamp') ?? '';
    const invalid = (reason: string) =>
      new AppError(
        'WEBHOOK_SIGNATURE_INVALID',
        'Webhook signature verification failed',
        HttpStatus.UNAUTHORIZED,
        { reason },
      );
    if (!/^\d{1,12}$/.test(ts)) throw invalid('timestamp missing');
    if (Math.abs(this.now() / 1000 - Number(ts)) > this.tolerance) {
      throw invalid('timestamp outside tolerance');
    }
    if (
      !verifyBankSignature(this.cfg.webhookSecret, ts, rawBody, header(headers, 'bank-signature'))
    ) {
      throw invalid('signature mismatch');
    }

    let body: BankWebhook;
    try {
      body = JSON.parse(rawBody.toString('utf8')) as BankWebhook;
    } catch {
      throw new AppError('WEBHOOK_MALFORMED', 'Webhook body is not JSON');
    }
    const eventId =
      header(headers, 'bank-webhook-id') ??
      body.id ??
      createHash('sha256').update(rawBody).digest('hex');
    const type = String(body.type);
    const p = body.data?.payment;
    if (
      p &&
      (type === 'payment.authorized' || type === 'payment.captured' || type === 'payment.failed')
    ) {
      const payment = toGatewayPayment(p);
      // The event says what happened; the embedded status is a snapshot that may already be later.
      payment.status =
        type === 'payment.captured'
          ? 'captured'
          : type === 'payment.failed'
            ? 'failed'
            : 'authorized';
      return { eventId, type, payment };
    }
    const r = body.data?.refund;
    if (r && type === 'refund.processed') {
      return {
        eventId,
        type,
        refund: {
          providerRefundId: r.id,
          providerPaymentId: r.paymentId,
          amountPaise: BigInt(r.amount.paise),
        },
      };
    }
    return { eventId, type: 'other', rawType: type };
  }

  async capture(providerPaymentId: string, amountPaise: bigint, currency: string): Promise<void> {
    await this.call(
      'POST',
      `/payments/${encodeURIComponent(providerPaymentId)}/capture`,
      { amount: { paise: Number(amountPaise), currency } },
      `capture_${providerPaymentId}`,
    );
  }

  async refund(
    providerPaymentId: string,
    amountPaise: bigint,
    idempotencyKey: string,
  ): Promise<GatewayRefund> {
    const body = await this.call<BankWireRefund>(
      'POST',
      `/payments/${encodeURIComponent(providerPaymentId)}/refunds`,
      { amount: { paise: Number(amountPaise), currency: 'INR' }, notes: idempotencyKey },
      idempotencyKey,
    );
    const status = body.status.toUpperCase();
    return {
      providerRefundId: body.id,
      status: status === 'PROCESSED' ? 'processed' : status === 'FAILED' ? 'failed' : 'pending',
    };
  }

  async fetchStatus(providerOrderId: string): Promise<GatewayPayment[]> {
    const items = await this.call<BankWirePayment[]>(
      'GET',
      `/orders/${encodeURIComponent(providerOrderId)}/payments`,
    );
    return items.map(toGatewayPayment);
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const auth = Buffer.from(`${this.cfg.keyId}:${this.cfg.keySecret}`).toString('base64');
    let res: Response;
    try {
      res = await fetch(`${this.cfg.apiBaseUrl.replace(/\/+$/, '')}/gateway${path}`, {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new AppError('PROVIDER_UNREACHABLE', 'bank is unreachable', HttpStatus.BAD_GATEWAY, {
        reason: (err as Error).message,
      });
    }
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      throw new AppError('PROVIDER_ERROR', 'bank rejected the request', HttpStatus.BAD_GATEWAY, {
        status: res.status,
        body: json,
      });
    }
    return json as T;
  }
}
