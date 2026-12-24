import { describe, expect, it } from 'vitest';
import { isNonPublicMediaHost, buildPublicMediaUrlStrict, buildPublicMediaUrl } from '../publicMedia.service';

describe('isNonPublicMediaHost', () => {
  it('accepts public hosts', () => {
    expect(isNonPublicMediaHost('example.com')).toBe(false);
    expect(isNonPublicMediaHost('cdn.example.com')).toBe(false);
    expect(isNonPublicMediaHost('1.1.1.1')).toBe(false);
  });
  it('rejects internal hostnames', () => {
    expect(isNonPublicMediaHost('localhost')).toBe(true);
    expect(isNonPublicMediaHost('host.docker.internal')).toBe(true);
    expect(isNonPublicMediaHost('svc.internal')).toBe(true);
    expect(isNonPublicMediaHost('svc.local')).toBe(true);
    expect(isNonPublicMediaHost('')).toBe(true);
  });
  it('rejects private IPv4 literals', () => {
    expect(isNonPublicMediaHost('127.0.0.1')).toBe(true);
    expect(isNonPublicMediaHost('10.0.0.1')).toBe(true);
    expect(isNonPublicMediaHost('192.168.1.1')).toBe(true);
    expect(isNonPublicMediaHost('169.254.169.254')).toBe(true);
  });
  it('rejects IPv6 loopback/unique-local', () => {
    expect(isNonPublicMediaHost('::1')).toBe(true);
    expect(isNonPublicMediaHost('fd00::1')).toBe(true);
  });
});

describe('buildPublicMediaUrlStrict', () => {
  const savedBase = process.env.MEDIA_PUBLIC_BASE_URL;
  const savedSecret = process.env.MEDIA_PUBLIC_TOKEN_SECRET;
  const savedNodeEnv = process.env.NODE_ENV;

  function withEnv(base: string | undefined, secret: string | undefined, nodeEnv: string | undefined, fn: () => void) {
    if (base === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = base;
    if (secret === undefined) delete process.env.MEDIA_PUBLIC_TOKEN_SECRET;
    else process.env.MEDIA_PUBLIC_TOKEN_SECRET = secret;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    try { fn(); } finally {
      if (savedBase === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL; else process.env.MEDIA_PUBLIC_BASE_URL = savedBase;
      if (savedSecret === undefined) delete process.env.MEDIA_PUBLIC_TOKEN_SECRET; else process.env.MEDIA_PUBLIC_TOKEN_SECRET = savedSecret;
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
    }
  }

  it('returns null when base/secret missing', () => {
    withEnv(undefined, 's', 'test', () => {
      expect(buildPublicMediaUrlStrict('m1')).toBeNull();
    });
    withEnv('https://example.com', undefined, 'test', () => {
      expect(buildPublicMediaUrlStrict('m1')).toBeNull();
    });
  });

  it('accepts a public https base outside production', () => {
    withEnv('https://example.com', 's', 'test', () => {
      const url = buildPublicMediaUrlStrict('m1');
      expect(url).not.toBeNull();
      expect(url).toContain('https://example.com/api/media/public/m1');
    });
  });

  it('rejects http base in production', () => {
    withEnv('http://example.com', 's', 'production', () => {
      expect(buildPublicMediaUrlStrict('m1')).toBeNull();
    });
  });

  it('rejects private/loopback base', () => {
    withEnv('https://127.0.0.1', 's', 'test', () => {
      expect(buildPublicMediaUrlStrict('m1')).toBeNull();
    });
    withEnv('https://localhost', 's', 'test', () => {
      expect(buildPublicMediaUrlStrict('m1')).toBeNull();
    });
  });

  it('preserves buildPublicMediaUrl (unchanged, simple behavior)', () => {
    withEnv('http://localhost:3000', 's', 'production', () => {
      // buildPublicMediaUrl does not enforce https-in-prod or private-host rejection
      expect(buildPublicMediaUrl('m1')).toContain('http://localhost:3000');
    });
  });
});
