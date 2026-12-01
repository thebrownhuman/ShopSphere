import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Payment env, parsed apart from the shared schema so the module stays self-contained. */
export const paymentEnvSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    RAZORPAY_KEY_ID: z
      .string()
      .startsWith('rzp_test_', 'only Razorpay test-mode keys are allowed')
      .optional(),
    RAZORPAY_KEY_SECRET: z.string().min(1).optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
    RAZORPAY_API_URL: z.string().url().default('https://api.razorpay.com/v1'),
    BANK_API_URL: z.string().url().default('http://localhost:4100/v1'),
    BANK_CHECKOUT_URL: z.string().url().default('http://localhost:4100/checkout'),
    BANK_KEY_ID: z.string().min(1).default('ssb_test_key_id'),
    BANK_KEY_SECRET: z.string().min(1).default('ssb_test_key_secret'),
    BANK_WEBHOOK_SECRET: z.string().min(1).default('ssb_test_webhook_secret'),
    /**
     * Which "ShopSphere Bank" backs provider `bank`: `sim` = apps/bank-sim (CI, E2E, default),
     * `real` = the separate bank gateway (BANK_API_BASE_URL etc.; BANK_KEY_ID, BANK_KEY_SECRET and
     * BANK_WEBHOOK_SECRET then hold that gateway's TEST credentials).
     */
    BANK_GATEWAY_MODE: z.enum(['sim', 'real']).default('sim'),
    BANK_API_BASE_URL: z.string().url().optional(),
    BANK_CHECKOUT_BASE_URL: z.string().url().optional(),
    BANK_PUBLISHABLE_KEY: z.string().startsWith('pk_').optional(),
    BANK_MERCHANT_ID: z.string().uuid().optional(),
    /**
     * The API key used before the current one (real mode, optional). Bank return redirects are
     * signed with the key the order was created with, so keep the old secret until orders made
     * with it have finished (bank orders expire after 30 min unpaid).
     */
    BANK_KEY_ID_PREVIOUS: z.string().min(1).optional(),
    BANK_KEY_SECRET_PREVIOUS: z.string().min(1).optional(),
    /** Worker -> API internal calls (reconcile) and manual refunds until admin RBAC lands. */
    PAYMENT_INTERNAL_TOKEN: z.string().min(16).default('dev-internal-token-change-me'),
    PAYMENT_DEV_ROUTES: bool.optional(),
    /** M4.36 QA toggle (forced payment outcomes). Never honoured when NODE_ENV=production. */
    PAYMENT_TEST_TOGGLE: bool.optional(),
  })
  .transform((env) => ({
    ...env,
    devRoutes: env.PAYMENT_DEV_ROUTES ?? env.NODE_ENV !== 'production',
    testToggle: env.NODE_ENV !== 'production' && (env.PAYMENT_TEST_TOGGLE ?? true),
    razorpay:
      env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET
        ? {
            keyId: env.RAZORPAY_KEY_ID,
            keySecret: env.RAZORPAY_KEY_SECRET,
            webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
          }
        : null,
    realBank:
      env.BANK_GATEWAY_MODE === 'real'
        ? {
            apiBaseUrl: env.BANK_API_BASE_URL ?? '',
            checkoutBaseUrl: env.BANK_CHECKOUT_BASE_URL ?? '',
            publishableKey: env.BANK_PUBLISHABLE_KEY ?? '',
            merchantId: env.BANK_MERCHANT_ID ?? null,
            keyId: env.BANK_KEY_ID,
            keySecret: env.BANK_KEY_SECRET,
            webhookSecret: env.BANK_WEBHOOK_SECRET,
            previousKey:
              env.BANK_KEY_ID_PREVIOUS && env.BANK_KEY_SECRET_PREVIOUS
                ? { keyId: env.BANK_KEY_ID_PREVIOUS, keySecret: env.BANK_KEY_SECRET_PREVIOUS }
                : null,
          }
        : null,
  }));

export type PaymentConfig = z.infer<typeof paymentEnvSchema>;
export const PAYMENT_CONFIG = Symbol('PAYMENT_CONFIG');

export function loadPaymentConfig(raw: Record<string, string | undefined>): PaymentConfig {
  const result = paymentEnvSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid payment environment: ${issues}`);
  }
  if (result.data.BANK_GATEWAY_MODE === 'real') {
    // Real mode must never fall back to the simulator's well-known keys.
    const required = [
      'BANK_API_BASE_URL',
      'BANK_CHECKOUT_BASE_URL',
      'BANK_PUBLISHABLE_KEY',
      'BANK_KEY_ID',
      'BANK_KEY_SECRET',
      'BANK_WEBHOOK_SECRET',
    ];
    const missing = required.filter((k) => !raw[k]);
    if (missing.length) {
      throw new Error(
        `Invalid payment environment: BANK_GATEWAY_MODE=real needs ${missing.join(', ')}`,
      );
    }
    if (!raw.BANK_KEY_ID_PREVIOUS !== !raw.BANK_KEY_SECRET_PREVIOUS) {
      throw new Error(
        'Invalid payment environment: set both BANK_KEY_ID_PREVIOUS and BANK_KEY_SECRET_PREVIOUS, or neither',
      );
    }
  }
  if (result.data.NODE_ENV === 'production' && raw.PAYMENT_INTERNAL_TOKEN === undefined) {
    throw new Error(
      'Invalid payment environment: PAYMENT_INTERNAL_TOKEN must be set in production',
    );
  }
  return result.data;
}
