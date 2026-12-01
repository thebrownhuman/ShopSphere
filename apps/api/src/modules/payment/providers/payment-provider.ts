import type { ProviderName } from '../domain/payment.types';

export interface CreateGatewayOrderInput {
  amountPaise: bigint;
  currency: string;
  /** Our order id, echoed back by the gateway. */
  receipt: string;
  idempotencyKey: string;
  /** Where the gateway sends the shopper back; gateways that fix it per order need it here. */
  returnUrl?: string;
}

export interface GatewayOrder {
  providerOrderId: string;
  amountPaise: bigint;
  currency: string;
}

export type GatewayPaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';

export interface GatewayPayment {
  providerPaymentId: string;
  providerOrderId: string;
  amountPaise: bigint;
  currency: string;
  status: GatewayPaymentStatus;
  method: string | null;
  errorReason: string | null;
}

export type NormalizedEvent =
  | {
      eventId: string;
      type: 'payment.authorized' | 'payment.captured' | 'payment.failed';
      payment: GatewayPayment;
    }
  | {
      eventId: string;
      type: 'refund.processed' | 'refund.failed';
      refund: { providerRefundId: string; providerPaymentId: string; amountPaise: bigint };
    }
  | { eventId: string; type: 'other'; rawType: string };

export interface GatewayRefund {
  providerRefundId: string;
  status: 'pending' | 'processed' | 'failed';
}

export type GatewayOrderState = 'open' | 'paid' | 'expired' | 'cancelled';

/** The query of a gateway's return redirect, as the storefront received it. */
export interface ReturnRedirect {
  providerOrderId: string;
  providerPaymentId: string | null;
  /** Outcome the gateway claims (e.g. AUTHORIZED, FAILED, CANCELLED). */
  status: string | null;
  /** API key whose secret signed the redirect; absent on legacy redirects. */
  keyId: string | null;
  signature: string;
}

export type ReturnCheck =
  /** Signature (or ownership) check failed: nothing may be recorded. */
  | { kind: 'rejected'; reason: string }
  /** Signature valid: the gateway did send the shopper back with this outcome. */
  | { kind: 'signed'; status: 'AUTHORIZED' | 'FAILED' | 'CANCELLED' }
  /** Unsigned redirect, confirmed by reading the order (and the claimed payment) from the gateway. */
  | { kind: 'confirmed'; orderState: GatewayOrderState; payment: GatewayPayment | null };

/** What the browser needs to open the gateway's hosted checkout. Card data never touches us. */
export type CheckoutDescriptor =
  | {
      kind: 'razorpay';
      keyId: string;
      providerOrderId: string;
      amountPaise: number;
      currency: string;
    }
  | { kind: 'redirect'; url: string };

export interface PaymentProvider {
  readonly name: ProviderName;
  /** The gateway captures authorised payments itself; reconciliation must not call capture(). */
  readonly autoCapture?: boolean;
  createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrder>;
  checkout(order: GatewayOrder, callbackUrl: string): CheckoutDescriptor;
  /** Verifies the signed browser redirect (order id | payment id). */
  verifySignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean;
  /**
   * For gateways with their own return-redirect scheme (real ShopSphere Bank): checks the
   * redirect's signature, or confirms an unsigned (legacy) redirect with an authenticated server
   * call. When present, the service uses it instead of verifySignature().
   */
  checkReturn?(input: ReturnRedirect): Promise<ReturnCheck>;
  /** The gateway order's lifecycle, for gateways that expire unpaid orders themselves. */
  fetchOrderState?(providerOrderId: string): Promise<GatewayOrderState>;
  /** Verifies and normalises a webhook; throws AppError WEBHOOK_SIGNATURE_INVALID on tamper. */
  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): NormalizedEvent;
  capture(providerPaymentId: string, amountPaise: bigint, currency: string): Promise<void>;
  refund(
    providerPaymentId: string,
    amountPaise: bigint,
    idempotencyKey: string,
  ): Promise<GatewayRefund>;
  fetchStatus(providerOrderId: string): Promise<GatewayPayment[]>;
}
