import cors, { type CorsOptions } from 'cors';
import type { RequestHandler } from 'express';

export interface CorsConfig {
  origins: string[];
  source: 'CORS_ORIGINS' | 'CORS_ORIGIN' | 'default' | 'none';
}

interface EnvLike {
  NODE_ENV?: string;
  CORS_ORIGINS?: string;
  CORS_ORIGIN?: string;
}

function normalizeOrigin(value: string, isProduction: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid CORS origin: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`CORS origin must use http or https: ${value}`);
  }
  if (isProduction && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('Localhost CORS origins are not allowed in production');
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`CORS origin must be an origin without credentials, path, query, or fragment: ${value}`);
  }
  return parsed.origin;
}

export function loadCorsOrigins(env: EnvLike = process.env): CorsConfig {
  const isProduction = (env.NODE_ENV ?? 'development') === 'production';
  const rawCorsOrigins = env.CORS_ORIGINS?.trim();
  const rawCorsOrigin = env.CORS_ORIGIN?.trim();
  const raw = rawCorsOrigins || rawCorsOrigin;
  const source = rawCorsOrigins ? 'CORS_ORIGINS' : rawCorsOrigin ? 'CORS_ORIGIN' : isProduction ? 'none' : 'default';

  if (!raw) {
    if (isProduction) return { origins: [], source: 'none' };
    return { origins: ['http://localhost:5173'], source: 'default' };
  }

  const entries = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.includes('*')) {
    throw new Error('CORS wildcard "*" is not allowed with credentials');
  }
  const origins = entries.map((entry) => normalizeOrigin(entry, isProduction));

  return {
    origins,
    source,
  };
}

export function createCorsMiddleware(config: CorsConfig): RequestHandler {
  const options: CorsOptions = {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (config.origins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  };
  const corsMiddleware = cors(options);
  return (req, res, next) => {
    res.vary('Origin');
    return corsMiddleware(req, res, next);
  };
}