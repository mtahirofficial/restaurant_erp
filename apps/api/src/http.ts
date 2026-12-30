import cors from 'cors';
import type express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveMysqlSslConfig } from './db/mysql.js';
import { MIN_CRON_SECRET_LENGTH } from './sync/cron-recovery.js';

export const DEFAULT_CORS_ORIGINS =
  'http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://localhost:1420,http://127.0.0.1:1420,http://tauri.localhost,tauri://localhost';

const TAURI_ALLOWED_ORIGINS = new Set(['http://tauri.localhost', 'tauri://localhost']);
const PLACEHOLDER_SECRET = 'replace-with-at-least-32-random-characters';

export class ProductionConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductionConfigurationError';
  }
}

export class CorsOriginError extends Error {
  readonly status = 403;
  readonly code = 'CORS_ORIGIN_DENIED';

  constructor(message = 'Origin is not allowed') {
    super(message);
    this.name = 'CorsOriginError';
  }
}

/**
 * Resolve Express `trust proxy` hop count safely for Hostinger's reverse proxy.
 * Never returns unbounded boolean `true` so client IP spoofing cannot bypass rate limits.
 */
export function resolveTrustProxy(raw = process.env.AUTH_TRUST_PROXY): false | number {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true') return 1;
  if (/^[1-3]$/.test(normalized)) return Number(normalized);
  throw new ProductionConfigurationError(
    'AUTH_TRUST_PROXY must be "false", "true", or an integer hop count between 0 and 3.',
  );
}

/**
 * Validate and parse CORS_ORIGIN allowlist.
 * When NODE_ENV=production, refuses missing/wildcard/malformed origins and plain HTTP web origins.
 */
export function resolveAllowedOrigins(
  raw = process.env.CORS_ORIGIN,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const source = isProduction ? (raw ?? '') : (raw ?? DEFAULT_CORS_ORIGINS);
  const entries = source
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (isProduction && entries.length === 0) {
    throw new ProductionConfigurationError(
      'CORS_ORIGIN must explicitly list allowed HTTPS origins when NODE_ENV=production.',
    );
  }

  const origins = new Set<string>();
  for (const entry of entries) {
    if (entry === '*' || entry.includes('*')) {
      throw new ProductionConfigurationError('CORS_ORIGIN cannot contain wildcard (*) entries.');
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new ProductionConfigurationError(`Invalid CORS_ORIGIN entry: "${entry}".`);
    }
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
      throw new ProductionConfigurationError(
        `CORS_ORIGIN entry "${entry}" must be an origin only (no path, query, or fragment).`,
      );
    }
    const normalized = `${parsed.protocol}//${parsed.host}`;
    if (isProduction && parsed.protocol !== 'https:' && !TAURI_ALLOWED_ORIGINS.has(normalized)) {
      throw new ProductionConfigurationError(
        `Production CORS_ORIGIN entry "${entry}" must use https:// (native Tauri origins are exempted).`,
      );
    }
    origins.add(normalized);
  }
  return origins;
}

/**
 * Fail-fast startup validation for production deployments (never logs secret values).
 */
export function validateProductionConfig(env: NodeJS.ProcessEnv = process.env): {
  trustProxy: false | number;
  allowedOrigins: Set<string>;
  warnings: string[];
} {
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const warnings: string[] = [];
  const trustProxy = resolveTrustProxy(env.AUTH_TRUST_PROXY);
  const allowedOrigins = resolveAllowedOrigins(env.CORS_ORIGIN, env);

  const portRaw = (env.PORT ?? '4000').trim();
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProductionConfigurationError('PORT must be an integer between 1 and 65535.');
  }

  if (isProduction) {
    const accessSecret = env.AUTH_ACCESS_SECRET?.trim() ?? '';
    if (accessSecret.length < 32 || accessSecret === PLACEHOLDER_SECRET) {
      throw new ProductionConfigurationError(
        'AUTH_ACCESS_SECRET must be set to a non-placeholder secret of at least 32 characters in production.',
      );
    }

    const cronSecret = env.SYNC_CRON_SECRET?.trim() ?? '';
    if (
      cronSecret &&
      (cronSecret.length < MIN_CRON_SECRET_LENGTH || cronSecret === PLACEHOLDER_SECRET)
    ) {
      throw new ProductionConfigurationError(
        `SYNC_CRON_SECRET must be at least ${MIN_CRON_SECRET_LENGTH} characters and non-placeholder when set.`,
      );
    }
    if (!cronSecret) {
      warnings.push(
        'SYNC_CRON_SECRET is unset; POST /api/sync/cron/process stays disabled (503). CLI cron-sweep.js remains available.',
      );
    }

    // Validates MYSQL_SSL / MYSQL_SSL_CA_PATH strictly (blocks MYSQL_SSL=false in production).
    resolveMysqlSslConfig(env);

    const hasInlineKey = Boolean(env.AUTH_OFFLINE_PRIVATE_KEY?.trim());
    const keyPath = env.AUTH_OFFLINE_PRIVATE_KEY_PATH?.trim() ?? '';
    if (!hasInlineKey && (!keyPath || !existsSync(path.resolve(keyPath)))) {
      warnings.push(
        'Offline grant signing key (AUTH_OFFLINE_PRIVATE_KEY / AUTH_OFFLINE_PRIVATE_KEY_PATH) is not configured or missing on disk.',
      );
    }
  }

  return { trustProxy, allowedOrigins, warnings };
}

export function createCorsMiddleware(allowedOrigins: Set<string>) {
  return cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) callback(null, true);
      else callback(new CorsOriginError('Origin is not allowed'));
    },
    credentials: true,
  });
}

export function apiErrorHandler(
  error: unknown,
  _request: express.Request,
  response: express.Response,
  _next: express.NextFunction,
) {
  void _next;
  if (error instanceof CorsOriginError) {
    return response.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }
  if (error && typeof error === 'object' && 'status' in error && error.status === 413) {
    return response.status(413).json({
      error: { code: 'REQUEST_TOO_LARGE', message: 'Request payload exceeds the allowed size' },
    });
  }
  // Never serialize driver errors, request bodies, credentials, or token values.
  console.error('API request failed', error instanceof Error ? error.name : 'UnknownError');
  return response
    .status(500)
    .json({ error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed' } });
}
