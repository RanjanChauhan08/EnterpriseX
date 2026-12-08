import { readFileSync } from 'node:fs';
import { z } from 'zod';

const secret = z.string().min(32, 'must be at least 32 characters');
const serviceUrl = (def: string) =>
  z
    .string()
    .default(def)
    .transform((v) => (/^https?:\/\//.test(v) ? v : `http://${v}`).replace(/\/+$/, ''))
    .pipe(z.string().url());
const bool = (def: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(def)
    .transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    /** Which deployment this is. Each has its own config file and secrets (see docs/deployment.md). */
    APP_ENV: z.enum(['local', 'test', 'staging', 'production']).default('local'),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().url(),
    /**
     * Connection to an existing database on the same server, used only to CREATE the EnterpriseX database
     * when it does not exist yet (shared-server hosting; see withSharedServer below).
     */
    DATABASE_ADMIN_URL: z.string().url().optional(),
    REDIS_URL: z.string().url().optional(),
    /**
     * bullmq (default): jobs go through Redis queues and a separate worker.
     * inline: no Redis at all. The API runs jobs itself from the PostgreSQL outbox and keeps rate-limit
     * counters in memory. Meant for one-instance hosting such as Render's free plan (see docs/deployment.md).
     */
    JOB_BACKEND: z.enum(['bullmq', 'inline']).default('bullmq'),
    JWT_ACCESS_SECRET: secret,
    SERVICE_TOKEN_SECRET: secret,
    // Internal services. A bare host:port (as Render's private-network references give) gets http:// added.
    FINANCE_URL: serviceUrl('http://localhost:8000'),
    AI_URL: serviceUrl('http://localhost:8100'),
    /** Sandbox vendor portal (PO transmission, signed acknowledgement webhooks) and document storage. */
    SANDBOX_URL: serviceUrl('http://localhost:8300'),
    SANDBOX_API_KEY: secret,
    VENDOR_WEBHOOK_SECRET: secret,
    PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
    /** AI assistant switch: false = the assistant answers 503 AI_DISABLED and the ERP keeps working. */
    AI_ENABLED: bool('true'),
    AI_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
    /** Per-user AI budget: requests per hour and tokens per day. */
    AI_RATE_PER_HOUR: z.coerce.number().int().positive().default(60),
    AI_TOKENS_PER_DAY: z.coerce.number().int().positive().default(200_000),
    PUBLIC_API_URL: serviceUrl('http://localhost:4000'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
    LOGIN_RATE_LIMIT: z.coerce.number().int().positive().default(10),
    REAUTH_WINDOW_SECONDS: z.coerce.number().int().positive().default(300),
    /** Price variance tolerated by the three-way match, in basis points (100 = 1%). */
    MATCH_PRICE_TOLERANCE_BPS: z.coerce.number().int().min(0).max(1000).default(100),
    /** Purchase orders at or above this amount need a second (finance) approval. */
    DUAL_APPROVAL_FROM_CENTS: z.coerce.number().int().positive().default(5_00_000_00),
    NOTIFICATION_DELAY_ALERT_SECONDS: z.coerce.number().int().positive().default(300),
    // Sandbox notification channels. SMTP_URL points at Mailpit locally; unset means "log only".
    SMTP_URL: z.string().url().optional(),
    MAIL_FROM: z.string().default('EnterpriseX (sandbox) <no-reply@enterprisex.test>'),
    /** Simulation aid: return one-time codes in API responses so the demo works without a real authenticator. */
    MFA_DEV_ECHO: bool('true'),
    RUN_JOBS_IN_API: bool('false'),
    MIGRATE_ON_START: bool('false'),
    SEED_DEMO_DATA: bool('false'),
  })
  .superRefine((v, ctx) => {
    if (v.RUN_JOBS_IN_API === false && v.JOB_BACKEND === 'inline')
      ctx.addIssue({
        code: 'custom',
        path: ['RUN_JOBS_IN_API'],
        message: 'must be true when JOB_BACKEND=inline (there is no separate worker)',
      });
  });

export type Env = z.infer<typeof schema>;

/**
 * Secret injection: any setting can instead be given as NAME_FILE=/run/secrets/name (Docker or
 * Kubernetes secrets), so secrets never have to sit in environment variables or compose files.
 */
const FILE_SECRETS = [
  'DATABASE_URL',
  'REDIS_URL',
  'JWT_ACCESS_SECRET',
  'SERVICE_TOKEN_SECRET',
  'SANDBOX_API_KEY',
  'VENDOR_WEBHOOK_SECRET',
  'SMTP_URL',
];
function withFileSecrets(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...source };
  for (const name of FILE_SECRETS) {
    const file = source[`${name}_FILE`];
    if (file && !out[name]) out[name] = readFileSync(file, 'utf8').trim();
  }
  return out;
}

/**
 * Shared PostgreSQL server: when DATABASE_URL is not set but SHARED_PG_* are (Render passes them from
 * another app's database with fromDatabase, so no password is copied by hand), EnterpriseX uses its OWN
 * database (DATABASE_NAME, default "enterprisex") on that server. Separate database = separate tables,
 * migrations and data from the other app.
 */
function withSharedServer(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const {
    SHARED_PG_HOST: host,
    SHARED_PG_PORT: port = '5432',
    SHARED_PG_USER: user,
    SHARED_PG_PASSWORD: password,
    SHARED_PG_DATABASE: adminDb,
  } = source;
  if (source.DATABASE_URL || !host || !user || !password || !adminDb) return source;
  const name = source.DATABASE_NAME ?? 'enterprisex';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error('Invalid configuration: DATABASE_NAME must be a plain lowercase identifier');
  const base = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
  return { ...source, DATABASE_URL: `${base}/${name}`, DATABASE_ADMIN_URL: `${base}/${encodeURIComponent(adminDb)}` };
}

/** On Render the API's own public URL (where the vendor portal delivers webhooks) is RENDER_EXTERNAL_URL. */
function withPlatformDefaults(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!source.PUBLIC_API_URL && source.RENDER_EXTERNAL_URL) return { ...source, PUBLIC_API_URL: source.RENDER_EXTERNAL_URL };
  return source;
}

/** Fails fast at startup with a readable list of bad settings (never prints their values). */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(withPlatformDefaults(withSharedServer(withFileSecrets(source))));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const data = parsed.data;
  if (!data.REDIS_URL && data.JOB_BACKEND === 'bullmq') data.REDIS_URL = 'redis://localhost:6379';
  return data;
}

export const env = loadEnv();

/** False in inline mode: no Redis connection is ever opened. */
export const redisEnabled = env.JOB_BACKEND === 'bullmq';
