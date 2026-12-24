/**
 * Tier A safety tests — pure logic only.
 *
 * Exercises the REAL OpenWA adapter classification / Retry-After parsing
 * through its public sendText() API with an injected mock fetch. No network,
 * no DB, no app boot. parseRetryAfter() is module-private, so it is covered
 * indirectly via the 429 response path (metaError.retryAfterSeconds).
 *
 * Run from the temp verification workspace with the already-installed tsx:
 *   node --import tsx --test test-tier-a-safety.mts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ADAPTER_PATH =
  'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final\\apps\\server\\src\\services\\whatsapp\\OpenWAWhatsAppAdapter.ts';
const SCHEMA_PATH =
  'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final\\prisma\\schema.prisma';

const { OpenWAWhatsAppAdapter } = await import(pathToFileURL(ADAPTER_PATH).href);

const CONFIG = { apiKey: 'test-key', sessionId: 'sess', baseUrl: 'http://openwa.local' };
const RECIPIENT = '15551234567';
const MESSAGE = 'hello';

function mockResponse(opts: {
  ok: boolean;
  status: number;
  retryAfter?: string | null;
  body?: unknown;
}) {
  return {
    ok: opts.ok,
    status: opts.status,
    headers: {
      get(name: string): string | null {
        if (name.toLowerCase() === 'retry-after') {
          return opts.retryAfter === undefined ? null : opts.retryAfter;
        }
        return null;
      },
    },
    async json() {
      return opts.body ?? {};
    },
  };
}

function adapterWith(fetchImpl: any) {
  return new OpenWAWhatsAppAdapter(CONFIG, fetchImpl);
}

/* ------------------------------------------------------------------ *
 * A. Retry-After parsing (via 429 send path)
 * ------------------------------------------------------------------ */

test('Retry-After: integer seconds are parsed', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: '120' }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.metaError?.httpStatus, 429);
  assert.equal(res.metaError?.retryAfterSeconds, 120);
});

test('Retry-After: zero seconds is a valid value', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: '0' }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.metaError?.retryAfterSeconds, 0);
});

test('Retry-After: HTTP-date format is parsed to a bounded future delta', async () => {
  const future = new Date(Date.now() + 120_000).toUTCString();
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: future }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  const v = res.metaError?.retryAfterSeconds;
  assert.equal(typeof v, 'number');
  assert.ok(v! >= 118 && v! <= 120, `expected ~120, got ${v}`);
});

test('Retry-After: invalid header yields undefined', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: 'not-a-date' }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.metaError?.retryAfterSeconds, undefined);
});

test('Retry-After: missing header yields undefined', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: null }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.metaError?.retryAfterSeconds, undefined);
});

test('Retry-After: adapter applies no cap (cap is DB-side, Tier B)', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429, retryAfter: '999999' }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  // parseRetryAfter itself does not clamp; clamping happens in setProviderCooldown (DB).
  assert.equal(res.metaError?.retryAfterSeconds, 999999);
});

/* ------------------------------------------------------------------ *
 * B/C. HTTP outcome classification + retry safety (adapter level)
 * ------------------------------------------------------------------ */

test('429 rate limit is classified as provider-unavailable', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 429 }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'WHATSAPP_PROVIDER_UNAVAILABLE');
  assert.equal(res.metaError?.httpStatus, 429);
});

test('409 session-not-ready is classified as provider-unavailable', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 409 }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'WHATSAPP_PROVIDER_UNAVAILABLE');
  assert.equal(res.metaError?.httpStatus, 409);
});

test('401 is non-success (terminal handling is worker-level, Tier B)', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 401 }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.metaError?.httpStatus, 401);
});

test('403 is non-success (terminal handling is worker-level, Tier B)', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 403 }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.metaError?.httpStatus, 403);
});

test('5xx is classified as send-failed', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: false, status: 500 }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'WHATSAPP_SEND_FAILED');
  assert.equal(res.metaError?.httpStatus, 500);
});

test('ambiguous outcome (transport throw) is non-success, never a resend signal', async () => {
  const adapter = adapterWith(async () => {
    throw new Error('network boom');
  });
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, false);
  assert.equal(res.errorCode, 'WHATSAPP_PROVIDER_UNAVAILABLE');
});

test('success control: 200 with messageId is success', async () => {
  const adapter = adapterWith(async () => mockResponse({ ok: true, status: 200, body: { messageId: 'm1' } }));
  const res = await adapter.sendText(RECIPIENT, MESSAGE);
  assert.equal(res.success, true);
  assert.equal(res.providerMessageId, 'm1');
});

/* ------------------------------------------------------------------ *
 * E. Repeat campaign default (genuine schema inspection)
 * ------------------------------------------------------------------ */

test('schema: CampaignExecution.allowRepeat defaults to false', () => {
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  const block = schema.match(/model\s+CampaignExecution\s*\{([\s\S]*?)\}/);
  assert.ok(block, 'CampaignExecution model block must exist');
  const field = block![1].match(/allowRepeat\s+Boolean\s+@default\((false|true)\)/);
  assert.ok(field, 'allowRepeat Boolean @default(...) field must exist');
  assert.equal(field![1], 'false', 'allowRepeat must default to false');
});