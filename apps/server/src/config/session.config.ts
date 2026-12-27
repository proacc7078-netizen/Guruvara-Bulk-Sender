import crypto from 'node:crypto';
import session from 'express-session';
import type { CookieOptions, Request, Response, NextFunction } from 'express';
import type { SessionData } from 'express-session';

import { recordAuditSafe } from '../services/audit.service';

export const SESSION_COOKIE_NAME = 'connect.sid';
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;
const WEAK_SECRET_PATTERNS = [
  /change[_ -]?me/i,
  /super[_ -]?secret/i,
  /session[_ -]?secret/i,
  /password/i,
  /example|placeholder|replace[_ -]?me|insecure|dev[_ -]?only/i,
  /^(.)\1+$/,
];

interface EnvLike {
  NODE_ENV?: string;
  SESSION_SECRET?: string;
  SESSION_SECRET_PREVIOUS?: string;
  SESSION_IDLE_TIMEOUT_MS?: string;
  SESSION_MAX_AGE_MS?: string;
}

export interface SessionConfig {
  isProduction: boolean;
  secret: string | string[];
  cookieName: string;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  cookie: CookieOptions;
}

export interface SessionTimeouts {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}

type SecureSessionData = SessionData & {
  userId?: string;
  passwordFingerprint?: string;
  createdAt?: number;
  lastActivityAt?: number;
};

function readPositiveIntStrict(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function isWeakSecret(value: string): boolean {
  if (value.length < MIN_SECRET_LENGTH) return true;
  if (WEAK_SECRET_PATTERNS.some((pattern) => pattern.test(value))) return true;
  const classes = [
    /[a-z]/,
    /[A-Z]/,
    /[0-9]/,
    /[^A-Za-z0-9]/,
  ].filter((pattern) => pattern.test(value)).length;
  return value.length < 64 && classes < 2;
}

export function passwordFingerprint(passwordHash: string): string {
  return crypto.createHash('sha256').update(passwordHash).digest('hex');
}

export function loadSessionSecret(env: EnvLike = process.env): string | string[] {
  const isProduction = (env.NODE_ENV ?? 'development') === 'production';
  const current = env.SESSION_SECRET?.trim();
  const previous = env.SESSION_SECRET_PREVIOUS?.trim();

  if (isProduction) {
    if (!current) throw new Error('SESSION_SECRET is required in production');
    if (isWeakSecret(current)) {
      throw new Error('SESSION_SECRET is missing, too short, or a known weak/default value in production');
    }
    const secrets: string[] = [current];
    if (previous) {
      if (previous.length < MIN_SECRET_LENGTH) {
        throw new Error('SESSION_SECRET_PREVIOUS must be at least 32 characters in production');
      }
      if (isWeakSecret(previous)) {
        throw new Error('SESSION_SECRET_PREVIOUS is a known weak/default value in production');
      }
      secrets.push(previous);
    }
    return secrets;
  }

  return current || crypto.randomBytes(32).toString('hex');
}

export function resolveSessionTimeouts(env: EnvLike = process.env): SessionTimeouts {
  return {
    idleTimeoutMs: readPositiveIntStrict(
      env.SESSION_IDLE_TIMEOUT_MS,
      DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      'SESSION_IDLE_TIMEOUT_MS',
    ),
    absoluteTimeoutMs: readPositiveIntStrict(
      env.SESSION_MAX_AGE_MS,
      DEFAULT_SESSION_ABSOLUTE_TIMEOUT_MS,
      'SESSION_MAX_AGE_MS',
    ),
  };
}

export function loadSessionConfig(env: EnvLike = process.env): SessionConfig {
  const isProduction = (env.NODE_ENV ?? 'development') === 'production';
  const { idleTimeoutMs, absoluteTimeoutMs } = resolveSessionTimeouts(env);
  if (idleTimeoutMs >= absoluteTimeoutMs) {
    throw new Error('SESSION_IDLE_TIMEOUT_MS must be less than SESSION_MAX_AGE_MS');
  }
  return {
    isProduction,
    secret: loadSessionSecret(env),
    cookieName: SESSION_COOKIE_NAME,
    idleTimeoutMs,
    absoluteTimeoutMs,
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: isProduction,
      path: '/',
      maxAge: idleTimeoutMs,
    },
  };
}

export function createSessionMiddleware(config: SessionConfig) {
  return session({
    name: config.cookieName,
    secret: config.secret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: config.cookie,
  });
}

export function clearSessionCookie(res: Response, config: Pick<SessionConfig, 'isProduction' | 'cookieName'>): void {
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.isProduction,
    path: '/',
  });
}

export function isSessionExpired(
  session: Pick<SecureSessionData, 'userId' | 'createdAt' | 'lastActivityAt'> | undefined,
  now: number,
  config: Pick<SessionConfig, 'idleTimeoutMs' | 'absoluteTimeoutMs'>,
): boolean {
  if (!session?.userId) return false;
  const createdAt = session.createdAt;
  const lastActivityAt = session.lastActivityAt;
  if (typeof createdAt !== 'number' || typeof lastActivityAt !== 'number') return true;
  if (now - createdAt > config.absoluteTimeoutMs) return true;
  if (now - lastActivityAt > config.idleTimeoutMs) return true;
  return false;
}

function shouldSkipSessionLifecycle(req: Request): boolean {
  if (req.path === '/api/auth/login' || req.path === '/api/health') return true;
  if (req.path.startsWith('/api/webhooks')) return true;
  return false;
}

export function createSessionLifecycleMiddleware(config: SessionConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (shouldSkipSessionLifecycle(req)) return next();

    const secureSession = req.session as SecureSessionData | undefined;
    if (!secureSession?.userId) return next();

    const now = Date.now();
    if (isSessionExpired(secureSession, now, config)) {
      recordAuditSafe('SESSION_REVOKED', req, {
        reason: 'SESSION_EXPIRED',
        method: req.method,
        path: req.originalUrl,
      });
      clearSessionCookie(res, config);
      req.session.destroy(() => {
        res.status(401).json({
          success: false,
          error: { code: 'SESSION_EXPIRED', message: 'Session expired. Please sign in again.' },
        });
      });
      return;
    }

    secureSession.lastActivityAt = now;
    next();
  };
}