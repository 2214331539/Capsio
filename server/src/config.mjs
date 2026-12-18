import { regionOf } from './oss.mjs';

const integer = (value, fallback, minimum, maximum) => {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Invalid integer configuration: ${value}`);
  }
  return parsed;
};

const optional = (env, key) => String(env[key] ?? '').trim();

export function readConfig(env = process.env) {
  const models = optional(env, 'OFFICIAL_MODELS_JSON');
  let officialModels = [];
  if (models) {
    officialModels = JSON.parse(models);
    if (!Array.isArray(officialModels)) throw new Error('OFFICIAL_MODELS_JSON must be an array');
  }
  return {
    host: optional(env, 'HOST') || '127.0.0.1',
    port: integer(env.PORT, 8081, 1, 65535),
    production: optional(env, 'NODE_ENV') === 'production',
    // True behind Nginx, so per-address limits see the client instead of the proxy.
    trustProxy: optional(env, 'TRUST_PROXY').toLowerCase() === 'true',
    databaseUrl: optional(env, 'DATABASE_URL'),
    dbPoolMax: integer(env.PG_POOL_MAX, 25, 2, 200),
    dbConnectionTimeoutMs: integer(env.PG_CONNECTION_TIMEOUT_MS, 5_000, 500, 60_000),
    dbStatementTimeoutMs: integer(env.PG_STATEMENT_TIMEOUT_MS, 30_000, 1_000, 300_000),
    jwtSecret: optional(env, 'JWT_SECRET'),
    // Encrypts channel keys in the database; derived from JWT_SECRET when unset.
    modelKeySecret: optional(env, 'MODEL_KEY_SECRET'),
    // Static files of the admin pages, served at /admin.
    adminDir: optional(env, 'ADMIN_DIR'),
    // App versions below the minimum are asked to update (client-policy.mjs).
    minClientVersion: optional(env, 'MIN_CLIENT_VERSION'),
    recommendedClientVersion: optional(env, 'RECOMMENDED_CLIENT_VERSION'),
    jwtIssuer: optional(env, 'JWT_ISSUER') || 'capsio-collaboration',
    accessTokenTtl: integer(env.ACCESS_TOKEN_TTL_SECONDS, 900, 60, 86_400),
    refreshTokenTtl: integer(env.REFRESH_TOKEN_TTL_SECONDS, 2_592_000, 600, 31_536_000),
    oss: {
      endpoint: optional(env, 'OSS_ENDPOINT'),
      region: optional(env, 'OSS_REGION'),
      bucket: optional(env, 'OSS_BUCKET'),
      accessKeyId: optional(env, 'OSS_ACCESS_KEY_ID'),
      accessKeySecret: optional(env, 'OSS_ACCESS_KEY_SECRET'),
      urlTtl: integer(env.OSS_URL_TTL_SECONDS, 900, 60, 3600),
    },
    sms: {
      // `sms`: Short Message Service texts codes this server makes; `pnvs`: Phone Number
      // Verification Service makes, texts and checks them (sms.mjs).
      service: (optional(env, 'SMS_SERVICE') || 'sms').toLowerCase(),
      accessKeyId:
        optional(env, 'SMS_ACCESS_KEY_ID') ||
        optional(env, 'ALIBABA_CLOUD_ACCESS_KEY_ID') ||
        optional(env, 'ALIBABA_CLOUD_SMS_ACCESS_KEY_ID'),
      accessKeySecret:
        optional(env, 'SMS_ACCESS_KEY_SECRET') ||
        optional(env, 'ALIBABA_CLOUD_ACCESS_KEY_SECRET') ||
        optional(env, 'ALIBABA_CLOUD_SMS_ACCESS_KEY_SECRET'),
      signName: optional(env, 'SMS_SIGN_NAME') || optional(env, 'ALIBABA_CLOUD_SMS_SIGN_NAME'),
      templateCode:
        optional(env, 'SMS_TEMPLATE_CODE') || optional(env, 'ALIBABA_CLOUD_SMS_TEMPLATE_CODE'),
      regionId: optional(env, 'SMS_REGION_ID') || 'cn-hangzhou',
      dryRun: String(env.SMS_DRY_RUN ?? '').toLowerCase() === 'true',
      developmentCode: optional(env, 'DEV_SMS_CODE'),
      // Test accounts that sign in with DEV_SMS_CODE instead of a real SMS.
      developmentPhones: optional(env, 'DEV_SMS_PHONES')
        .split(',')
        .map((phone) => phone.trim())
        .filter(Boolean),
    },
    // Recovery window flag: after restoring from an earlier DB backup, allow devices whose
    // local baseRevision is ahead of the restored database to push without silent conflict loops.
    sync: {
      allowAheadRevision: optional(env, 'SYNC_ALLOW_AHEAD_REVISION').toLowerCase() === 'true',
    },
    // OpenAlex's API key, for signed-in users' paper searches through /v1/openalex.
    openalex: {
      apiKey: optional(env, 'OPENALEX_API_KEY'),
    },
    officialModel: {
      endpoint: optional(env, 'OFFICIAL_MODEL_ENDPOINT'),
      chatEndpoint: optional(env, 'OFFICIAL_MODEL_CHAT_ENDPOINT'),
      apiKey: optional(env, 'OFFICIAL_MODEL_API_KEY'),
      defaultModel: optional(env, 'OFFICIAL_MODEL_ID'),
      provider: optional(env, 'OFFICIAL_MODEL_PROVIDER') || 'openai',
      models: officialModels,
      maxBodyBytes: integer(env.MAX_MODEL_BODY_BYTES, 4_194_304, 16_384, 16_777_216),
      upstreamTimeoutMs: integer(env.UPSTREAM_TIMEOUT_MS, 180_000, 5_000, 600_000),
      // Optional comma-separated host allowlist for model channels (e.g. api.deepseek.com).
      allowedChannelHosts: optional(env, 'CHANNEL_ALLOWED_HOSTS')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    },
  };
}

export function assertProductionConfig(config) {
  const missing = [];
  if (!config.databaseUrl) missing.push('DATABASE_URL');
  if (config.jwtSecret.length < 32) missing.push('JWT_SECRET(32+ chars)');
  if (!config.oss.endpoint) missing.push('OSS_ENDPOINT');
  if (!config.oss.bucket) missing.push('OSS_BUCKET');
  if (!config.oss.accessKeyId) missing.push('OSS_ACCESS_KEY_ID');
  if (!config.oss.accessKeySecret) missing.push('OSS_ACCESS_KEY_SECRET');
  try {
    regionOf(config.oss);
  } catch {
    missing.push('OSS_REGION');
  }
  if (!['sms', 'pnvs'].includes(config.sms.service)) missing.push('SMS_SERVICE (sms or pnvs)');
  if (config.sms.developmentCode && !config.sms.developmentPhones.length) {
    // Without a list the fixed code would sign anyone in as any number.
    missing.push('DEV_SMS_PHONES (required with DEV_SMS_CODE)');
  }
  if (missing.length) throw new Error(`Missing production configuration: ${missing.join(', ')}`);
}
