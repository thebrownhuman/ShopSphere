# ShopSphere Bank (simulator)

> **Sim vs real.** Provider `bank` ("ShopSphere Bank") has two backends, picked by
> `BANK_GATEWAY_MODE` in `apps/api`: `sim` (default) talks to this simulator and is what CI, the
> integration tests and every Playwright E2E use; `real` talks to the owner's real bank gateway
> (separate repo). See [Real bank gateway](#real-bank-gateway-bank_gateway_modereal) below.

The owner's own bank gateway, simulated. It speaks Razorpay's protocol so ShopSphere uses one
adapter for both (`apps/api/src/modules/payment/providers/razorpay-compatible.provider.ts`).
State is in memory and resets on restart.

```bash
pnpm --filter @shopsphere/bank-sim dev      # http://localhost:4100, dev console /dev
# or: docker compose -f infra/docker-compose.yml up -d bank-sim
```

## Protocol

| Step | What |
| --- | --- |
| Merchant API | HTTP Basic `key_id:key_secret`. `POST /v1/orders {amount, currency, receipt}` (honours `Idempotency-Key`), `GET /v1/orders/:id`, `GET /v1/orders/:id/payments`, `GET /v1/payments/:id`, `POST /v1/payments/:id/capture {amount}`, `POST /v1/payments/:id/refund {amount}` (honours `Idempotency-Key`), `POST /v1/payouts {amount, reference_id, narration, fund_account: {name, account_number, ifsc}}` (seller payouts, M5.7; settles instantly with a `utr`, account numbers ending `0000` are `rejected`; honours `Idempotency-Key`), `GET /v1/payouts/:id`. Errors: `{error: {code, description}}`. |
| Hosted checkout | `GET /checkout?order_id&key_id&callback_url`. Card (Luhn + expiry + CVV, then 3-D Secure OTP), net banking login, or UPI. Card data is only ever entered here. |
| Redirect back | `303` to `callback_url?payment_id&order_id&signature`, signature = hex HMAC-SHA256(key_secret, `order_id\|payment_id`). Failures carry `error_code`, `error_description` instead. `callback_url` origin must be in `ALLOWED_CALLBACK_ORIGINS`. |
| Webhooks | `POST WEBHOOK_URL`, body like Razorpay's (`event`, `payload.payment.entity`), headers `x-bank-signature` = hex HMAC-SHA256(webhook_secret, raw body) and `x-bank-event-id`. Events: `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed`. Retried 5× with backoff on non-2xx. |

## Test controls

OTP `123456` (anything else fails 3-D Secure). Any future expiry, any CVV.

| Card | Result |
| --- | --- |
| 4111 1111 1111 1111 (Visa debit), 5555 5555 5555 4444 (MC credit), 6080 0000 0000 0000 (RuPay) | captured |
| 4000 0000 0000 0002 | declined |
| 4000 0000 0000 0010 | pending until resolved in `/dev` |
| 4000 0000 0000 0028 | late capture after `LATE_CAPTURE_DELAY_MS` (default 20 s) |
| 4000 0000 0000 0036 | charged twice (two captures, tests first-capture-wins refund) |
| 4000 0000 0000 0044 | authorized only; merchant (reconciliation) must capture |

UPI: `success@ssb`, `failure@ssb`, `pending@ssb`, `late@ssb`; any other VPA succeeds. Net banking customer
ID `fail` / `pending` / `late`; anything else succeeds.

`/dev` lists payments (resolve pending: capture / fail) and webhook deliveries (replay with the same event
id to test receiver idempotency).

Env: see `.env.example`. Defaults match the API's `BANK_*` defaults.

## Real bank gateway (`BANK_GATEWAY_MODE=real`)

The owner's bank (Java/Spring, separate private repo) has a merchant gateway on which
"ShopSphere Retail Pvt Ltd" is an active merchant with TEST keys. Adapter:
`apps/api/src/modules/payment/providers/real-bank.provider.ts` (provider name stays `bank`, so
orders, outbox, first-capture-wins and the webhook route `POST /payments/webhooks/bank` are shared).

| | Simulator (`sim`) | Real gateway (`real`) |
| --- | --- | --- |
| API | `BANK_API_URL` (`/v1/orders`…) | `BANK_API_BASE_URL` + `/gateway/orders`…, money `{paise, currency}` |
| Auth | Basic `BANK_KEY_ID:BANK_KEY_SECRET` | same vars, holding the gateway TEST key; `Idempotency-Key` on every money call |
| Checkout | `BANK_CHECKOUT_URL?order_id&key_id&callback_url` | `BANK_CHECKOUT_BASE_URL/{orderId}?key=BANK_PUBLISHABLE_KEY`; `returnUrl` is fixed when the order is created |
| Return redirect | HMAC we verify | `?order_id&payment_id&status&key_id&signature`, HMAC-SHA256 with the secret of the key named by `key_id` (current or `BANK_KEY_*_PREVIOUS`); no `key_id` (legacy) = confirmed with `GET /gateway/orders/{id}` |
| Webhook signature | `x-bank-signature` = HMAC(raw body) | `Bank-Signature: v1=HMAC(whsec, ts + "." + body)` (one or two `v1=`), `Bank-Webhook-Timestamp` within 5 min, dedupe on `Bank-Webhook-Id` |
| Capture | immediate (or via `/dev`) | AUTOMATIC: bank job ~1 min after the OTP; until then the order shows "Payment pending" |
| Methods | card, UPI, net banking, fixed OTP `123456` | the bank's own cards only; OTP is mailed to Mailpit (`TEST_OTP_MAILBOX`) |
| Seller payouts (`/v1/payouts`) | yes | not offered by the gateway: payouts are refused (stay PROCESSING, no key is sent anywhere) |

Return redirect (bank v1.1.1). `signature` = lowercase hex HMAC-SHA256(key secret, message), where
message is `order_id|payment_id` (`status=AUTHORIZED`), `order_id|payment_id|FAILED` (`FAILED`) or
`order_id||CANCELLED` (cancel link, no `payment_id`); compared in constant time. The storefront's
`/checkout/result` forwards the query to `POST /payments/:orderId/verify`. A valid AUTHORIZED marks
the payment PENDING, FAILED marks the attempt failed, CANCELLED records nothing. A bad signature or
an unknown `key_id` is logged and rejected (400 `SIGNATURE_INVALID`) without recording anything. The
redirect is only a hint either way: the order is PAID only on `payment.captured` or a captured
payment read from the bank. After rotating the gateway key, keep the old one as
`BANK_KEY_ID_PREVIOUS`/`BANK_KEY_SECRET_PREVIOUS` until orders made with it have ended (orders
expire after 30 min unpaid).

Status mapping (bank -> ours): `AUTHORIZED` -> authorized (payment PENDING); `CAPTURED`,
`PARTIALLY_REFUNDED`, `DISPUTED` -> captured (order PAID); `REFUNDED` -> refunded; `FAILED`, `VOIDED`,
`EXPIRED` -> failed; `CREATED`, `REQUIRES_OTP` -> nothing yet. Bank order `EXPIRED` (30 min unpaid)
or `CANCELLED` -> our open payment becomes EXPIRED (a capture arriving anyway is refunded).
Reconciliation polls `/gateway/orders/{id}/payments` and `/gateway/orders/{id}` but never captures
(the bank does). There is no void endpoint: an uncaptured authorisation expires after 7 days. Refunds
always send the amount (the bank refunds in full when it is left out).

Setup (local only, never commit values):

1. Bring the bank sandbox up from the bank repo (`docs/ops/shopsphere-sandbox.md`): API on
   :18080, hosted checkout on :3100, Mailpit on :18025, webhook endpoint
   `http://localhost:4000/payments/webhooks/bank`.
2. Copy `BANK_API_BASE_URL`, `BANK_CHECKOUT_BASE_URL`, `BANK_MERCHANT_ID`, `BANK_KEY_ID`,
   `BANK_KEY_SECRET`, `BANK_PUBLISHABLE_KEY`, `BANK_WEBHOOK_SECRET` from the bank's
   `infra/loadtest/out/shopsphere.env` into `apps/api/.env` (gitignored) and set
   `BANK_GATEWAY_MODE=real`. Re-seeding the bank issues a new key: copy again.
3. Opt-in live check, with the API running on :4000 in real mode: from `apps/api`,
   `node --env-file=.env scripts/real-bank-live.mjs`. Skipped unless `BANK_GATEWAY_MODE=real`;
   also needs `TEST_CARD_*` and `TEST_OTP_*` from `shopsphere.env` in the same `.env`. It pays
   with the test card (OTP read from Mailpit), waits for the `payment.captured` webhook
   (AUTOMATIC capture takes about a minute), checks the order is PAID, refunds part of it and
   waits for `refund.processed`. It forwards the bank's return redirect to verify like the
   storefront does, checks a tampered signature is rejected, and fails on a redirect without
   `key_id` unless `LIVE_ALLOW_LEGACY_REDIRECT=1`.
