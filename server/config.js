import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const env = process.env;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

const dataDir = path.resolve(env.DATA_DIR || './data');
const backupDir = path.resolve(env.BACKUP_DIR || './backup-store');
const keyDir = path.resolve(env.DEV_KEY_DIR || './.dev-keys');
for (const d of [dataDir, path.join(dataDir, 'uploads')]) fs.mkdirSync(d, { recursive: true });

// Secrets come from the environment in production. In dev/test they are generated once and kept
// OUTSIDE the data dir so a copy of the database never carries its own keys.
function secret(name) {
  const v = env[name];
  if (v) {
    const b = Buffer.from(v, 'base64');
    if (b.length < 32) throw new Error(`${name} must be at least 32 bytes, base64 encoded`);
    return b;
  }
  if (isProd) throw new Error(`${name} is required in production (generate: openssl rand -base64 48)`);
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const f = path.join(keyDir, name.toLowerCase());
  if (fs.existsSync(f)) return Buffer.from(fs.readFileSync(f, 'utf8'), 'base64');
  const b = crypto.randomBytes(48);
  fs.writeFileSync(f, b.toString('base64'), { mode: 0o600 });
  return b;
}

const appSecret = secret('APP_SECRET');
const hk = (info) => Buffer.from(crypto.hkdfSync('sha256', appSecret, Buffer.alloc(0), info, 32));

export const config = {
  port: Number(env.PORT || 8080),
  dataDir,
  dbPath: path.join(dataDir, 'moil.db'),
  uploadsDir: path.join(dataDir, 'uploads'),
  backupDir,
  tz: 'Africa/Lusaka',
  // keys
  otpPepper: hk('moil:otp-pepper'),
  fieldKey: hk('moil:field-encryption'),
  tokenKey: hk('moil:confirm-token'),
  backupKey: (() => {
    const b = secret('BACKUP_KEY');
    return Buffer.from(crypto.hkdfSync('sha256', b, Buffer.alloc(0), 'moil:backup-aes256', 32));
  })(),
  // network
  trustProxy: env.TRUST_PROXY ? (env.TRUST_PROXY === 'true' ? 1 : env.TRUST_PROXY) : false,
  cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProd,
  tlsCert: env.TLS_CERT_FILE || '',
  tlsKey: env.TLS_KEY_FILE || '',
  // alerts and backup
  alertWebhook: env.ALERT_WEBHOOK_URL || '',
  s3: env.BACKUP_S3_BUCKET
    ? {
        bucket: env.BACKUP_S3_BUCKET,
        prefix: env.BACKUP_S3_PREFIX || 'moil/',
        region: env.BACKUP_S3_REGION || 'af-south-1',
        endpoint: env.BACKUP_S3_ENDPOINT || undefined,
      }
    : null,
  mail: {
    driver: (() => {
      const explicit = env.MAIL_DRIVER || env.MOIL_EMAIL_TRANSPORT || '';
      if (explicit) return ['disabled', 'dry-run', 'outbox'].includes(explicit) ? 'outbox' : explicit;
      const sender = env.MAIL_SENDER || env.BREVO_FROM || env.MOIL_BREVO_FROM || env.SENDGRID_FROM || env.MOIL_SENDGRID_FROM || env.MOIL_GRAPH_SENDER || '';
      if ((env.MS_TENANT_ID || env.MOIL_GRAPH_TENANT_ID) && (env.MS_CLIENT_ID || env.MOIL_GRAPH_CLIENT_ID) && (env.MS_CLIENT_SECRET || env.MOIL_GRAPH_CLIENT_SECRET) && sender) return 'graph';
      if ((env.BREVO_API_KEY || env.MOIL_BREVO_API_KEY) && sender) return 'brevo';
      if ((env.SENDGRID_API_KEY || env.MOIL_SENDGRID_API_KEY) && sender) return 'sendgrid';
      return 'outbox';
    })(),
    tenant: env.MS_TENANT_ID || env.MOIL_GRAPH_TENANT_ID || '', clientId: env.MS_CLIENT_ID || env.MOIL_GRAPH_CLIENT_ID || '', clientSecret: env.MS_CLIENT_SECRET || env.MOIL_GRAPH_CLIENT_SECRET || '',
    brevoKey: env.BREVO_API_KEY || env.MOIL_BREVO_API_KEY || '', sendgridKey: env.SENDGRID_API_KEY || env.MOIL_SENDGRID_API_KEY || '',
    sender: env.MAIL_SENDER || env.BREVO_FROM || env.MOIL_BREVO_FROM || env.SENDGRID_FROM || env.MOIL_SENDGRID_FROM || env.MOIL_GRAPH_SENDER || '', adminCopy: env.MAIL_ADMIN_COPY || '',
  },
  // WhatsApp Business Cloud API. When unset, messages are recorded in the outbox (demo) but not delivered.
  whatsapp: {
    driver: env.WHATSAPP_DRIVER || (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID ? 'cloud' : 'outbox'),
    token: env.WHATSAPP_TOKEN || '', phoneId: env.WHATSAPP_PHONE_ID || '',
    apiVersion: env.WHATSAPP_API_VERSION || 'v19.0',
  },
  // Human verification at sign-in. 'builtin' = self-hosted picture challenge (no third party). 'turnstile' = Cloudflare Turnstile when its keys are set. 'off' only for automated tests.
  captcha: {
    mode: env.CAPTCHA || (isTest ? 'off' : (env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? 'turnstile' : 'builtin')),
    turnstileSiteKey: env.TURNSTILE_SITE_KEY || '', turnstileSecret: env.TURNSTILE_SECRET_KEY || '',
    key: hk('captcha-v1'),
  },
  publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
  journalFlushMs: Number(env.JOURNAL_FLUSH_MS || 2000),
  snapshotEveryMin: Number(env.SNAPSHOT_EVERY_MIN || 60),
  disableScheduler: env.DISABLE_SCHEDULER === 'true',
  seedDemo: env.SEED_DEMO === 'true',
  company: {
    name: 'MOIL Energies Zambia Limited',
    address: 'Plot No. F692/P/2, 7070 Road, Kasupe Area, Lusaka',
    email: 'info@moilzambia.com',
    phone: '+260 779 777 677',
    tpin: env.COMPANY_TPIN || '1002345678',
  },
};
