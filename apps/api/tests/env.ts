// Test configuration. Separate database and Redis DB, so tests never touch development data.
export const FINANCE_PORT = Number(process.env.TEST_FINANCE_PORT ?? 18_100);
export const AI_PORT = Number(process.env.TEST_AI_PORT ?? 18_200);
export const SANDBOX_PORT = Number(process.env.TEST_SANDBOX_PORT ?? 18_300);
/** The API also listens on a real port during tests, so the sandbox can deliver webhooks to it. */
export const API_PORT = Number(process.env.TEST_API_PORT ?? 18_400);
export const SECRETS = {
  JWT_ACCESS_SECRET: 'test-access-secret-that-is-at-least-32-characters',
  SERVICE_TOKEN_SECRET: 'test-service-secret-that-is-at-least-32-characters',
  SANDBOX_API_KEY: 'test-sandbox-key-that-is-at-least-32-characters',
  VENDOR_WEBHOOK_SECRET: 'test-vendor-secret-that-is-at-least-32-chars',
};
export const TEST_ENV = {
  NODE_ENV: 'test',
  APP_ENV: 'test',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/enterprisex_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/14',
  ...SECRETS,
  FINANCE_URL: `http://127.0.0.1:${FINANCE_PORT}`,
  AI_URL: `http://127.0.0.1:${AI_PORT}`,
  SANDBOX_URL: `http://127.0.0.1:${SANDBOX_PORT}`,
  PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
  PROVIDER_TIMEOUT_MS: '3000',
  LOG_LEVEL: 'silent',
  MFA_DEV_ECHO: 'true',
  LOGIN_RATE_LIMIT: '1000',
  FAULT_INJECTION: 'true',
};
