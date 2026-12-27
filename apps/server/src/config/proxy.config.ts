import { isIP } from 'node:net';
import type { Express } from 'express';

export interface ProxyConfig {
  trustProxy: false | number | string[];
  source: 'trusted-proxy-ips' | 'trusted-proxy-hops' | 'disabled';
}

interface EnvLike {
  TRUSTED_PROXY_IPS?: string;
  TRUST_PROXY_HOPS?: string;
}

function isValidProxyEntry(entry: string): boolean {
  if (entry === 'loopback' || entry === 'linklocal' || entry === 'unpriv') return true;
  if (entry.includes('/')) {
    const [address, prefix] = entry.split('/');
    const version = isIP(address);
    if (version === 4) return /^\d{1,2}$/.test(prefix) && Number(prefix) <= 32;
    if (version === 6) return /^\d{1,3}$/.test(prefix) && Number(prefix) <= 128;
    return false;
  }
  return isIP(entry) !== 0;
}

export function loadTrustProxyConfig(env: EnvLike = process.env): ProxyConfig {
  const rawIps = env.TRUSTED_PROXY_IPS?.trim();
  const rawHops = env.TRUST_PROXY_HOPS?.trim();

  if (rawIps && rawHops) {
    throw new Error('Set only one of TRUSTED_PROXY_IPS or TRUST_PROXY_HOPS');
  }

  if (rawIps) {
    const entries = rawIps.split(',').map((entry) => entry.trim()).filter(Boolean);
    if (entries.length === 0) throw new Error('TRUSTED_PROXY_IPS is empty');
    const invalid = entries.find((entry) => !isValidProxyEntry(entry));
    if (invalid) throw new Error(`Invalid TRUSTED_PROXY_IPS entry: ${invalid}`);
    return { trustProxy: entries, source: 'trusted-proxy-ips' };
  }

  if (rawHops) {
    const parsed = Number(rawHops);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error('TRUST_PROXY_HOPS must be a non-negative integer');
    }
    return { trustProxy: parsed, source: 'trusted-proxy-hops' };
  }

  return { trustProxy: false, source: 'disabled' };
}

export function applyTrustProxy(app: Express, config: ProxyConfig): void {
  app.set('trust proxy', config.trustProxy);
}