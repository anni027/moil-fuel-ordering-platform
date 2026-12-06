import { defineConfig, devices } from '@playwright/test';
import { DEFAULT_BASE_URL } from './e2e/harness.mjs';

export default defineConfig({
  testDir: './e2e',
  outputDir: '.qa/playwright-results',
  timeout: 300_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [
    ['list'],
    ['html', { outputFolder: '.qa/playwright-report', open: 'never' }],
  ],
  use: {
    baseURL: (process.env.MOIL_E2E_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
