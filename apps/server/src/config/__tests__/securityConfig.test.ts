import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/audit.service', () => ({
  recordAuditSafe: vi.fn(),
}));

import { recordAuditSafe } from '../../services/audit.service';
import {
  SESSION_COOKIE_NAME,
  clearSessionCookie,
  createSessionLifecycleMiddleware,
  createSessionMiddleware,
  isSessionExpired,
  loadSessionConfig,
  loadSessionSecret,
  resolveSessionTimeouts,
  type SessionConfig,
} from '../session.config';
import { applyTrustProxy, loadTrustProxyConfig } from '../proxy.config';
import { createCorsMiddleware, loadCorsOrigins } from '../cors.config';
import { createSecurityHeaders } from '../../middleware/securityHeaders';
import { createRequestContext } from '../../middleware/requestContext';
import { createErrorHandler, createNotFoundHandler } from '../../middleware/errorHandling';

const STRONG_SECRET = 'Kilo-Test-Secret-0123456789abcdefABCDEF';
const STRONG_PREVIOUS = 'Kilo-Test-Previous-9876543210zyxwvuts';
const activeServers: Server[] = [];

function listen(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    activeServers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Unable to determine listening port'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}` });
    });
  });
}

function sessionCookie(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const raw = cookies.find((cookie) => cookie.startsWith('connect.sid='));
  if (!raw) return '';
  const value = raw.split(';')[0];
  return value === 'connect.sid=' ? '' : value;
}

function lifecycleApp(config: SessionConfig): express.Express {
  const app = express();
  app.use(createSessionMiddleware(config));
  app.use(createSessionLifecycleMiddleware(config));
  app.post('/login', (req, res) => {
    req.session.userId = 'user-1';
    req.session.passwordFingerprint = 'fingerprint';
    req.session.createdAt = Date.now();
    req.session.lastActivityAt = Date.now();
    req.session.save((error) => {
      if (error) {
        res.status(500).json({ error: 'SAVE_FAILED' });
        return;
      }
      res.json({ ok: true });
    });
  });
  app.post('/login-invalid', (req, res) => {
    req.session.userId = 'user-1';
    req.session.createdAt = Date.now();
    req.session.save((error) => {
      if (error) {
        res.status(500).json({ error: 'SAVE_FAILED' });
        return;
      }
      res.json({ ok: true });
    });
  });
  app.get('/whoami', (req, res) => {
    res.json({ userId: req.session.userId ?? null });
  });
  app.get('/meta', (req, res) => {
    res.json({ lastActivityAt: req.session.lastActivityAt ?? null });
  });
  return app;
}

async function waitFor(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  for (const server of activeServers.splice(0)) server.close();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('session configuration', () => {
  it('applies secure cookie and default timeouts in development/test', () => {
    const config = loadSessionConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: STRONG_SECRET,
    });
    expect(config.isProduction).toBe(false);
    expect(config.cookie.httpOnly).toBe(true);
    expect(config.cookie.sameSite).toBe('strict');
    expect(config.cookie.secure).toBe(false);
    expect(config.cookie.path).toBe('/');
    expect(config.cookie.maxAge).toBe(30 * 60 * 1000);
    expect(config.idleTimeoutMs).toBe(30 * 60 * 1000);
    expect(config.absoluteTimeoutMs).toBe(24 * 60 * 60 * 1000);
  });

  it('requires a strong production secret and supports a previous secret', () => {
    expect(() => loadSessionSecret({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    expect(() => loadSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'short' })).toThrow(/too short/);
    expect(() =>
      loadSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'change-me'.repeat(8) }),
    ).toThrow(/weak|known weak/i);

    const secrets = loadSessionSecret({
      NODE_ENV: 'production',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_SECRET_PREVIOUS: STRONG_PREVIOUS,
    });
    expect(Array.isArray(secrets)).toBe(true);
    expect(secrets).toEqual([STRONG_SECRET, STRONG_PREVIOUS]);

    const config = loadSessionConfig({
      NODE_ENV: 'production',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_IDLE_TIMEOUT_MS: '1800000',
      SESSION_MAX_AGE_MS: '86400000',
    });
    expect(config.cookie.secure).toBe(true);
    expect(Array.isArray(config.secret)).toBe(true);
  });

  it('rejects weak or missing previous production secrets', () => {
    expect(() =>
      loadSessionSecret({
        NODE_ENV: 'production',
        SESSION_SECRET: STRONG_SECRET,
        SESSION_SECRET_PREVIOUS: 'short',
      }),
    ).toThrow(/at least 32/);
    expect(() =>
      loadSessionSecret({
        NODE_ENV: 'production',
        SESSION_SECRET: STRONG_SECRET,
        SESSION_SECRET_PREVIOUS: 'change-me'.repeat(8),
      }),
    ).toThrow(/weak|known weak/i);
  });

  it('generates a random non-production secret when missing', () => {
    const first = loadSessionSecret({ NODE_ENV: 'test' });
    const second = loadSessionSecret({ NODE_ENV: 'test' });
    expect(typeof first).toBe('string');
    expect(first).not.toBe(second);
    expect((first as string).length).toBe(64);
  });

  it('resolves positive integer timeouts and rejects invalid values', () => {
    expect(resolveSessionTimeouts({})).toEqual({
      idleTimeoutMs: 30 * 60 * 1000,
      absoluteTimeoutMs: 24 * 60 * 60 * 1000,
    });
    expect(resolveSessionTimeouts({ SESSION_IDLE_TIMEOUT_MS: '1000', SESSION_MAX_AGE_MS: '2000' })).toEqual({
      idleTimeoutMs: 1000,
      absoluteTimeoutMs: 2000,
    });
    expect(() => resolveSessionTimeouts({ SESSION_IDLE_TIMEOUT_MS: '0' })).toThrow(/positive integer/);
    expect(() => resolveSessionTimeouts({ SESSION_IDLE_TIMEOUT_MS: '-1' })).toThrow(/positive integer/);
    expect(() => resolveSessionTimeouts({ SESSION_IDLE_TIMEOUT_MS: '1.5' })).toThrow(/positive integer/);
    expect(() =>
      loadSessionConfig({
        NODE_ENV: 'test',
        SESSION_SECRET: STRONG_SECRET,
        SESSION_IDLE_TIMEOUT_MS: '2000',
        SESSION_MAX_AGE_MS: '2000',
      }),
    ).toThrow(/must be less than/);
  });
});

describe('session lifecycle middleware', () => {
  it('expires an idle session, clears the cookie, and audits', async () => {
    const config = loadSessionConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_IDLE_TIMEOUT_MS: '100',
      SESSION_MAX_AGE_MS: '10000',
    });
    config.cookie.maxAge = 60000;
    const { baseUrl } = await listen(lifecycleApp(config));

    const login = await fetch(`${baseUrl}/login`, { method: 'POST' });
    expect(login.status).toBe(200);
    const cookie = sessionCookie(login);
    expect(cookie).not.toBe('');

    await waitFor(150);
    const response = await fetch(`${baseUrl}/whoami`, { headers: { cookie } });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SESSION_EXPIRED');
    expect(sessionCookie(response)).toBe('');

    expect(vi.mocked(recordAuditSafe)).toHaveBeenCalledWith(
      'SESSION_REVOKED',
      expect.objectContaining({ method: 'GET', path: '/whoami' }),
      expect.objectContaining({ reason: 'SESSION_EXPIRED' }),
    );
  });

  it('expires a session with missing timestamps', async () => {
    const config = loadSessionConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_IDLE_TIMEOUT_MS: '60000',
      SESSION_MAX_AGE_MS: '120000',
    });
    const { baseUrl } = await listen(lifecycleApp(config));

    const login = await fetch(`${baseUrl}/login-invalid`, { method: 'POST' });
    expect(login.status).toBe(200);
    const cookie = sessionCookie(login);
    const response = await fetch(`${baseUrl}/whoami`, { headers: { cookie } });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('SESSION_EXPIRED');
  });

  it('refreshes lastActivityAt on valid requests', async () => {
    const config = loadSessionConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_IDLE_TIMEOUT_MS: '60000',
      SESSION_MAX_AGE_MS: '120000',
    });
    const { baseUrl } = await listen(lifecycleApp(config));

    const login = await fetch(`${baseUrl}/login`, { method: 'POST' });
    const cookie = sessionCookie(login);
    const first = (await (await fetch(`${baseUrl}/meta`, { headers: { cookie } })).json()) as {
      lastActivityAt: number;
    };
    await waitFor(50);
    const second = (await (await fetch(`${baseUrl}/meta`, { headers: { cookie } })).json()) as {
      lastActivityAt: number;
    };
    expect(second.lastActivityAt).toBeGreaterThan(first.lastActivityAt);
  });

  it('does not treat a request without a session as expired', async () => {
    const config = loadSessionConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: STRONG_SECRET,
      SESSION_IDLE_TIMEOUT_MS: '100',
      SESSION_MAX_AGE_MS: '10000',
    });
    const { baseUrl } = await listen(lifecycleApp(config));
    const response = await fetch(`${baseUrl}/whoami`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { userId: string | null }).userId).toBeNull();
  });
});

describe('isSessionExpired', () => {
  const config = { idleTimeoutMs: 1000, absoluteTimeoutMs: 2000 };
  const now = 10_000_000;

  it('detects idle and absolute expiry and missing timestamps', () => {
    expect(isSessionExpired({ userId: 'u', createdAt: now - 1500, lastActivityAt: now - 1500 }, now, config)).toBe(true);
    expect(isSessionExpired({ userId: 'u', createdAt: now - 2500, lastActivityAt: now - 1000 }, now, config)).toBe(true);
    expect(isSessionExpired({ userId: 'u', createdAt: now - 500 }, now, config)).toBe(true);
    expect(isSessionExpired({ userId: 'u', createdAt: now - 1000, lastActivityAt: now - 500 }, now, config)).toBe(false);
  });

  it('does not expire a session without a user id', () => {
    expect(isSessionExpired({}, now, config)).toBe(false);
  });
});

describe('trusted proxy configuration', () => {
  it('disables trust proxy by default and supports hops or IP lists', () => {
    expect(loadTrustProxyConfig({})).toEqual({ trustProxy: false, source: 'disabled' });
    expect(loadTrustProxyConfig({ TRUST_PROXY_HOPS: '1' })).toEqual({ trustProxy: 1, source: 'trusted-proxy-hops' });
    expect(loadTrustProxyConfig({ TRUST_PROXY_HOPS: '0' })).toEqual({ trustProxy: 0, source: 'trusted-proxy-hops' });
    expect(loadTrustProxyConfig({ TRUSTED_PROXY_IPS: '127.0.0.1,10.0.0.0/8' })).toEqual({
      trustProxy: ['127.0.0.1', '10.0.0.0/8'],
      source: 'trusted-proxy-ips',
    });
  });

  it('rejects conflicting, invalid, or negative proxy settings', () => {
    expect(() => loadTrustProxyConfig({ TRUSTED_PROXY_IPS: '127.0.0.1', TRUST_PROXY_HOPS: '1' })).toThrow(
      /only one/,
    );
    expect(() => loadTrustProxyConfig({ TRUSTED_PROXY_IPS: 'not-an-ip' })).toThrow(/Invalid TRUSTED_PROXY_IPS/);
    expect(() => loadTrustProxyConfig({ TRUST_PROXY_HOPS: '-1' })).toThrow(/non-negative/);
    expect(() => loadTrustProxyConfig({ TRUST_PROXY_HOPS: '1.5' })).toThrow(/non-negative/);
  });

  it('honours IPv4-mapped IPv6 X-Forwarded-For values when the socket is trusted', async () => {
    async function ipFor(trustProxy: false | number | string[]): Promise<string> {
      const app = express();
      applyTrustProxy(app, { trustProxy, source: 'disabled' });
      app.get('/ip', (_req, res) => res.json({ ip: _req.ip }));
      const { baseUrl } = await listen(app);
      const response = await fetch(`${baseUrl}/ip`, { headers: { 'X-Forwarded-For': '::ffff:203.0.113.9' } });
      return ((await response.json()) as { ip: string }).ip;
    }

    expect(await ipFor(['127.0.0.1', '::ffff:127.0.0.1'])).toBe('::ffff:203.0.113.9');
  });

  it('honours trusted proxy headers only for configured proxies', async () => {
    async function ipFor(trustProxy: false | number | string[]): Promise<string> {
      const app = express();
      applyTrustProxy(app, { trustProxy, source: 'disabled' });
      app.get('/ip', (_req, res) => res.json({ ip: _req.ip }));
      const { baseUrl } = await listen(app);
      const response = await fetch(`${baseUrl}/ip`, { headers: { 'X-Forwarded-For': '203.0.113.9' } });
      return ((await response.json()) as { ip: string }).ip;
    }

    expect(await ipFor(false)).toBe('127.0.0.1');
    expect(await ipFor(['127.0.0.1'])).toBe('203.0.113.9');
    expect(await ipFor(['10.0.0.1'])).toBe('127.0.0.1');
  });
});

describe('CORS configuration', () => {
  it('defaults to the local dev origin and rejects wildcards and malformed origins', () => {
    expect(loadCorsOrigins({ NODE_ENV: 'development' })).toEqual({
      origins: ['http://localhost:5173'],
      source: 'default',
    });
    expect(loadCorsOrigins({ NODE_ENV: 'production' })).toEqual({ origins: [], source: 'none' });
    expect(() => loadCorsOrigins({ CORS_ORIGINS: '*' })).toThrow(/wildcard/);
    expect(() => loadCorsOrigins({ CORS_ORIGINS: 'not-a-url' })).toThrow(/Invalid CORS origin/);
    expect(() => loadCorsOrigins({ CORS_ORIGINS: 'https://app.test/api' })).toThrow(/without credentials, path/);
    expect(() => loadCorsOrigins({ CORS_ORIGINS: 'https://app.test/?x=1' })).toThrow(/without credentials, path/);
    expect(() => loadCorsOrigins({ CORS_ORIGINS: 'https://app.test/#x' })).toThrow(/without credentials, path/);
    expect(() =>
      loadCorsOrigins({ NODE_ENV: 'production', CORS_ORIGINS: 'https://app.test,http://localhost:5173' }),
    ).toThrow(/Localhost CORS origins/);
  });

  it('supports the new allowlist and the legacy single-origin fallback', () => {
    expect(loadCorsOrigins({ CORS_ORIGINS: 'https://a.test,https://b.test' })).toEqual({
      origins: ['https://a.test', 'https://b.test'],
      source: 'CORS_ORIGINS',
    });
    expect(loadCorsOrigins({ CORS_ORIGINS: 'https://a.test' })).toEqual({
      origins: ['https://a.test'],
      source: 'CORS_ORIGINS',
    });
    expect(loadCorsOrigins({ CORS_ORIGIN: 'https://legacy.test' })).toEqual({
      origins: ['https://legacy.test'],
      source: 'CORS_ORIGIN',
    });
    expect(loadCorsOrigins({ CORS_ORIGINS: 'https://new.test', CORS_ORIGIN: 'https://legacy.test' })).toEqual({
      origins: ['https://new.test'],
      source: 'CORS_ORIGINS',
    });
  });

  it('emits credentials headers for allowed origins and none for disallowed origins', async () => {
    const config = loadCorsOrigins({ CORS_ORIGINS: 'https://app.test,https://api.test' });
    const app = express();
    app.use(createCorsMiddleware(config));
    app.get('/data', (_req, res) => res.json({ ok: true }));

    const { baseUrl } = await listen(app);
    const allowed = await fetch(`${baseUrl}/data`, { headers: { Origin: 'https://app.test' } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.test');
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
    expect(allowed.headers.get('vary')).toContain('Origin');

    const disallowed = await fetch(`${baseUrl}/data`, { headers: { Origin: 'https://evil.test' } });
    expect(disallowed.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await fetch(`${baseUrl}/data`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://api.test',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://api.test');
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
  });
});

describe('security headers', () => {
  it('sets defensive headers and HSTS only in production', async () => {
    async function headersFor(isProduction: boolean): Promise<Headers> {
      const app = express();
      app.use(createSecurityHeaders(isProduction));
      app.get('/health', (_req, res) => res.sendStatus(204));
      const { baseUrl } = await listen(app);
      return (await fetch(`${baseUrl}/health`)).headers;
    }

    const dev = await headersFor(false);
    expect(dev.get('x-content-type-options')).toBe('nosniff');
    expect(dev.get('x-frame-options')).toBe('DENY');
    expect(dev.get('referrer-policy')).toBe('no-referrer');
    expect(dev.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(dev.get('strict-transport-security')).toBeNull();

    const prod = await headersFor(true);
    expect(prod.get('strict-transport-security')).toContain('max-age=31536000');
    expect(prod.get('x-frame-options')).toBe('DENY');
  });
});

describe('request context and error handling', () => {
  function errorApp(limit?: string): express.Express {
    const app = express();
    if (limit) app.use(express.json({ limit }));
    else app.use(express.json());
    app.use(createRequestContext());
    app.post('/echo', (req, res) => res.json({ body: req.body }));
    app.get('/boom', () => {
      throw new Error('super-secret-stack-details');
    });
    app.use(createNotFoundHandler());
    app.use(createErrorHandler());
    return app;
  }

  it('returns a JSON 404 with the request id and exposes it in the header', async () => {
    const { baseUrl } = await listen(errorApp());
    const response = await fetch(`${baseUrl}/missing`);
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(response.headers.get('x-request-id')).toBe(body.error.requestId);
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('returns a generic 500 without leaking the error details', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { baseUrl } = await listen(errorApp());
    const response = await fetch(`${baseUrl}/boom`);
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).not.toContain('super-secret-stack-details');
    expect(JSON.stringify(body)).not.toContain('super-secret-stack-details');
    expect(spy).toHaveBeenCalledWith('[UNHANDLED_ERROR]', expect.stringContaining('super-secret-stack-details'));
  });

  it('returns INVALID_JSON for malformed JSON bodies', async () => {
    const { baseUrl } = await listen(errorApp());
    const response = await fetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');
  });

  it('returns PAYLOAD_TOO_LARGE for oversized JSON bodies', async () => {
    const { baseUrl } = await listen(errorApp('1kb'));
    const response = await fetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'x'.repeat(2000) }),
    });
    expect(response.status).toBe(413);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('clearSessionCookie', () => {
  it('clears the session cookie with secure production defaults', () => {
    const res = { clearCookie: vi.fn() } as unknown as import('express').Response;
    clearSessionCookie(res, { isProduction: true, cookieName: SESSION_COOKIE_NAME });
    expect(res.clearCookie).toHaveBeenCalledWith(
      SESSION_COOKIE_NAME,
      expect.objectContaining({ httpOnly: true, sameSite: 'strict', secure: true, path: '/' }),
    );
  });
});