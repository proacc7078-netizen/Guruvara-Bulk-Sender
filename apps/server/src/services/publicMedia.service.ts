import crypto from 'crypto';

const TOKEN_VERSION = 'v1';

function secret(): string {
  return process.env.MEDIA_PUBLIC_TOKEN_SECRET || '';
}

function signature(mediaId: string): string {
  return crypto.createHmac('sha256', secret()).update(`${TOKEN_VERSION}:${mediaId}`).digest('hex');
}

export function buildPublicMediaUrl(mediaId: string): string | null {
  const baseUrl = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl || !secret() || !/^https?:\/\//i.test(baseUrl) || !mediaId) return null;
  return `${baseUrl}/api/media/public/${encodeURIComponent(mediaId)}?token=${signature(mediaId)}`;
}

/**
 * Strict public-media URL builder for URLs handed to OpenWA (which fetches
 * the URL itself behind an SSRF guard).
 *
 * Unlike buildPublicMediaUrl(), this returns null unless the configured base
 * URL is publicly reachable from OpenWA:
 * - https: required in production (http: tolerated only outside production,
 *   e.g. loopback-exempt dev topologies are still rejected below);
 * - the hostname must not be a loopback / RFC1918-private / CGNAT /
 *   link-local / reserved IP literal, and must not be an internal-only
 *   hostname (localhost, host.docker.internal, *.internal/*.local/...).
 *
 * DNS-resolved private addresses cannot be checked from here (no DNS lookup
 * at URL-build time); OpenWA's own SSRF guard remains the authoritative
 * second layer. Returns null (fail closed) instead of throwing, and never
 * includes tokens or credentials in any output.
 */
export function buildPublicMediaUrlStrict(mediaId: string): string | null {
  const baseUrl = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl || !secret() || !mediaId) return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'https:' && scheme !== 'http:') return null;
  if (process.env.NODE_ENV === 'production' && scheme !== 'https:') return null;
  if (isNonPublicMediaHost(parsed.hostname)) return null;
  return `${baseUrl}/api/media/public/${encodeURIComponent(mediaId)}?token=${signature(mediaId)}`;
}

/**
 * True when a media-base hostname can never be publicly fetched by OpenWA:
 * an IP literal in a non-public range, or an internal-only hostname.
 * Exported for unit tests. Never performs DNS resolution.
 */
export function isNonPublicMediaHost(hostname: string): boolean {
  const host = (hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (isNonPublicIpLiteral(host)) return true;
  return (
    host === 'localhost' ||
    host === 'host.docker.internal' ||
    host === 'host.containers.internal' ||
    /\.localhost$/i.test(host) ||
    /\.(internal|local|lan|home|corp|intranet|invalid|test|example)$/i.test(host)
  );
}

function isNonPublicIpLiteral(host: string): boolean {
  if (isIPv4Literal(host)) return isBlockedIPv4(host);
  if (host.includes(':')) return isBlockedIPv6(host);
  return false;
}

function isIPv4Literal(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0) >>> 0;
}

function inCidr4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
}

/** Mirrors OpenWA 0.24.0 ssrf-guard BLOCKED_V4 ranges (fail closed, no allowlist here). */
function isBlockedIPv4(ip: string): boolean {
  const BLOCKED: ReadonlyArray<readonly [string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  return BLOCKED.some(([base, bits]) => inCidr4(ip, base, bits));
}

/** Conservative IPv6 blocklist mirroring OpenWA's guard (loopback, link-local, unique-local, multicast, unspecified). */
function isBlockedIPv6(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === '::' ||
    h === '::1' ||
    h === '::ffff:0:0' ||
    h.startsWith('fe80:') ||
    h.startsWith('fec0:') ||
    h.startsWith('fc00:') ||
    h.startsWith('fd00:') ||
    h.startsWith('ff00:')
  );
}

export function verifyPublicMediaToken(mediaId: string, token: string): boolean {
  if (!mediaId || !token || !secret()) return false;
  const expected = Buffer.from(signature(mediaId), 'hex');
  let actual: Buffer;
  try { actual = Buffer.from(token, 'hex'); } catch { return false; }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
