import { defineConfig, devices } from '@playwright/test';

/**
 * Authenticated PRODUCTION Study smoke (real browser, real backend).
 *
 * Unlike playwright.config.ts (mocked Supabase, local build), this config drives
 * the deployed frontend and the real Supabase project with the dedicated smoke
 * account. It is run only by the "Authenticated Study production smoke" job in
 * .github/workflows/production-smoke.yml — never by `npm run test:e2e`.
 *
 * Privacy: traces, screenshots and video are OFF. A trace would record the
 * password typed into the login form and every Authorization header; a
 * screenshot could capture the account email.
 */
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;

export default defineConfig({
  testDir: './e2e/production',
  testMatch: /.*\.prod\.ts/,
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  // Every attempt spends real model calls; the job owns the single bounded retry policy.
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  timeout: 12 * 60_000,
  expect: { timeout: 20_000 },
  use: {
    baseURL: (process.env.SMOKE_BASE_URL || 'https://solo-ai-v2-mu.vercel.app').replace(/\/+$/, ''),
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    launchOptions: executablePath
      ? { executablePath, args: (process.env.PLAYWRIGHT_CHROMIUM_ARGS || '--no-sandbox --disable-gpu --disable-dev-shm-usage').split(' ').filter(Boolean) }
      : {},
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
