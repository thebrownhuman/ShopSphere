import { defineConfig, devices } from '@playwright/test';

/**
 * E2E against the docker-compose stack (`pnpm infra:up`). Starts the API and web dev server on
 * their own ports and a dedicated `shopsphere_e2e` database so local data is untouched.
 * Override E2E_DATABASE_URL / E2E_REDIS_URL if your compose ports differ.
 */
const API_PORT = Number(process.env.E2E_API_PORT ?? 4200);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3100);
const API_URL = `http://localhost:${API_PORT}`;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const DATABASE_URL =
  process.env.E2E_DATABASE_URL ??
  'postgresql://shopsphere:shopsphere@localhost:5432/shopsphere_e2e?schema=public';
export const REDIS_URL = process.env.E2E_REDIS_URL ?? 'redis://localhost:6379/5';
const SEARCH_INDEX = process.env.E2E_SEARCH_INDEX ?? 'products_e2e';
export const MAILPIT_URL = process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025';

export default defineConfig({
  testDir: './e2e',
  // Mock journeys have their own configs (playwright.catalog.config.ts, playwright.checkout.config.ts).
  testIgnore: /(catalog(-api)?|checkout(-api)?|reviews|returns|a11y)\.spec\.ts/,
  timeout: 60_000,
  fullyParallel: false,
  // One API, DB and per-IP rate limiter shared by every test (like the checkout-api config).
  // Default workers = cores/2, which on big machines fires >10 OTP requests in one window.
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'line' : 'list',
  use: { baseURL: WEB_URL, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm prisma migrate deploy && pnpm prisma db seed && pnpm build && pnpm start',
      cwd: '../api',
      url: `${API_URL}/healthz`,
      timeout: 180_000,
      reuseExistingServer: !process.env.CI,
      env: {
        NODE_ENV: 'development',
        PORT: String(API_PORT),
        DATABASE_URL,
        REDIS_URL,
        CORS_ORIGINS: WEB_URL,
        WEB_URL,
        API_URL,
        RATE_LIMIT_PER_MINUTE: '1000',
        // Own index, rebuilt from this DB on every start: the default `products` index is shared
        // with dev/other E2E DBs, so search tiles would carry SKU ids this DB doesn't have.
        SEARCH_INDEX: SEARCH_INDEX,
        SEED_REINDEX: '1',
      },
    },
    {
      command: `pnpm exec next dev -p ${WEB_PORT}`,
      url: WEB_URL,
      timeout: 180_000,
      reuseExistingServer: !process.env.CI,
      env: { NEXT_PUBLIC_API_URL: API_URL },
    },
  ],
});
