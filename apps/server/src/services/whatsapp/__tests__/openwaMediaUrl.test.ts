/**
 * Phase 9C.1 — OpenWA media URL SSRF protection tests.
 *
 * Tests resolveOpenWAMediaUrl() and isUnsafeHostname() exported from
 * OpenWAWhatsAppAdapter.ts.
 *
 * Run from apps/server/:
 *   npx vitest run src/services/whatsapp/__tests__/openwaMediaUrl.test.ts
 */
import { describe, expect, it } from 'vitest';
import {
  isUnsafeHostname,
  resolveOpenWAMediaUrl,
} from '../OpenWAWhatsAppAdapter';

function media(url: string) {
  return { path: '/tmp/media.png', mimeType: 'image/png', url };
}

function expectReject(result: { ok: boolean; reason?: string }, reasonContains: string) {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toContain(reasonContains);
}

describe('resolveOpenWAMediaUrl — valid public HTTPS URLs', () => {
  it('accepts a plain public HTTPS URL', () => {
    const result = resolveOpenWAMediaUrl(media('https://example.com/image.png'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url).toBe('https://example.com/image.png');
  });

  it('accepts a public HTTPS URL with path and query', () => {
    const result = resolveOpenWAMediaUrl(
      media('https://cdn.example.com/media/foo.jpg?token=abc&v=2')
    );
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.url).toBe('https://cdn.example.com/media/foo.jpg?token=abc&v=2');
  });

  it('accepts http scheme', () => {
    const result = resolveOpenWAMediaUrl(media('http://example.com/image.png'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url).toBe('http://example.com/image.png');
  });

  it('accepts a valid public IPv4 address', () => {
    const result = resolveOpenWAMediaUrl(media('https://93.184.216.34/image.png'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url).toBe('https://93.184.216.34/image.png');
  });

  it('accepts a valid public IPv6 address', () => {
    const result = resolveOpenWAMediaUrl(media('https://[2001:db8::1]/image.png'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url).toBe('https://[2001:db8::1]/image.png');
  });

  it('treats undefined media as missing URL', () => {
    const result = resolveOpenWAMediaUrl(undefined);
    expectReject(result, 'externally reachable media URL');
  });

  it('treats media without url as missing URL', () => {
    const result = resolveOpenWAMediaUrl({ path: '/tmp/x.png', mimeType: 'image/png' });
    expectReject(result, 'externally reachable media URL');
  });

  it('treats empty url string as missing URL', () => {
    const result = resolveOpenWAMediaUrl(media(''));
    expectReject(result, 'externally reachable media URL');
  });

  it('treats whitespace-only url as missing URL', () => {
    const result = resolveOpenWAMediaUrl(media('   '));
    expectReject(result, 'externally reachable media URL');
  });
});

describe('resolveOpenWAMediaUrl — unsupported schemes and malformed URLs', () => {
  it('rejects file:// scheme', () => {
    const result = resolveOpenWAMediaUrl(media('file:///etc/passwd'));
    expectReject(result, 'http(s)');
  });

  it('rejects ftp:// scheme', () => {
    const result = resolveOpenWAMediaUrl(media('ftp://example.com/file'));
    expectReject(result, 'http(s)');
  });

  it('rejects ws:// scheme', () => {
    const result = resolveOpenWAMediaUrl(media('ws://example.com/socket'));
    expectReject(result, 'http(s)');
  });

  it('rejects a relative path (no scheme)', () => {
    const result = resolveOpenWAMediaUrl(media('/local/media.png'));
    expectReject(result, 'http(s)');
  });

  it('rejects a malformed URL', () => {
    const result = resolveOpenWAMediaUrl(media('ht tp://example.com'));
    expectReject(result, 'http(s)');
  });
});

describe('resolveOpenWAMediaUrl — credentials in URL', () => {
  it('rejects embedded userinfo (username)', () => {
    const result = resolveOpenWAMediaUrl(media('https://user:pass@example.com/img.png'));
    expectReject(result, 'credentials');
  });

  it('rejects embedded userinfo (username only)', () => {
    const result = resolveOpenWAMediaUrl(media('https://user@example.com/img.png'));
    expectReject(result, 'credentials');
  });

  it('rejects embedded userinfo (password only)', () => {
    const result = resolveOpenWAMediaUrl(media('https://:pass@example.com/img.png'));
    expectReject(result, 'credentials');
  });
});

describe('resolveOpenWAMediaUrl — unsafe IPv4 hostnames', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.255',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '192.168.255.255',
    '169.254.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.255',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '0.0.0.0',
    '0.255.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
  ])('rejects IPv4 %s', (ip) => {
    const result = resolveOpenWAMediaUrl(media(`https://${ip}/image.png`));
    expectReject(result, 'private');
  });
});

describe('resolveOpenWAMediaUrl — unsafe IPv6 hostnames', () => {
  it.each([
    '::',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'ff00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:192.168.0.1',
    '::ffff:0:0',
  ])('rejects IPv6 %s', (ip) => {
    const result = resolveOpenWAMediaUrl(media(`https://[${ip}]/image.png`));
    expectReject(result, 'private');
  });
});

describe('resolveOpenWAMediaUrl — non-IP hostnames', () => {
  it.each(['localhost', 'localhost.localdomain', 'localhost.example.com'])(
    'rejects hostname %s',
    (host) => {
      const result = resolveOpenWAMediaUrl(media(`https://${host}/image.png`));
      expectReject(result, 'private');
    }
  );

  it('accepts a public domain name (DNS not checked at CMS level)', () => {
    const result = resolveOpenWAMediaUrl(media('https://example.com/image.png'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url).toBe('https://example.com/image.png');
  });
});

describe('isUnsafeHostname — direct unit checks', () => {
  it.each([
    ['localhost', true],
    ['localhost.example.com', true],
    ['127.0.0.1', true],
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['192.168.0.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['224.0.0.1', true],
    ['240.0.0.1', true],
    ['0.0.0.0', true],
    ['::', true],
    ['::1', true],
    ['fc00::1', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['fe80::1%eth0', true],
    ['ff02::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:10.0.0.1', true],
    ['example.com', false],
    ['93.184.216.34', false],
    ['2001:db8::1', false],
    ['', true],
  ])('isUnsafeHostname(%s) => %s', (host, expected) => {
    expect(isUnsafeHostname(host)).toBe(expected);
  });
});
