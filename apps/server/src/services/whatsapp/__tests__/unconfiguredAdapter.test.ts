/**
 * Phase 9C.2 — Unconfigured WhatsApp adapter safe result tests.
 *
 * Tests that UnconfiguredWhatsAppAdapter.sendText(), sendMedia(), and
 * getMessageStatus() return safe explicit results instead of throwing,
 * so the delivery service does not interpret an unattempted provider call
 * as TRANSPORT_AMBIGUOUS.
 *
 * Run from apps/server/:
 *   npx vitest run src/services/whatsapp/__tests__/unconfiguredAdapter.test.ts
 */
import { describe, expect, it } from 'vitest';
import { UnconfiguredWhatsAppAdapter } from '../UnconfiguredWhatsAppAdapter';

describe('UnconfiguredWhatsAppAdapter — sendText', () => {
  it('returns a safe failure SendResult instead of throwing', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const result = await adapter.sendText('+15551234567', 'Hello');
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('WHATSAPP_PROVIDER_NOT_CONFIGURED');
    expect(result.errorMessage).toContain('not configured');
    expect(result.errorMessage).toContain('not attempted');
    expect(result.providerMessageId).toBeUndefined();
  });

  it('does not mark the recipient as SENT or DELIVERED', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const result = await adapter.sendText('+15551234567', 'Hello');
    expect(result.success).toBe(false);
  });
});

describe('UnconfiguredWhatsAppAdapter — sendMedia', () => {
  it('returns a safe failure SendResult instead of throwing', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const media = { path: '/tmp/media.png', mimeType: 'image/png' };
    const result = await adapter.sendMedia('+15551234567', media);
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('WHATSAPP_PROVIDER_NOT_CONFIGURED');
    expect(result.errorMessage).toContain('not configured');
    expect(result.errorMessage).toContain('not attempted');
    expect(result.providerMessageId).toBeUndefined();
  });

  it('does not mark the recipient as SENT or DELIVERED', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const media = { path: '/tmp/media.png', mimeType: 'image/png' };
    const result = await adapter.sendMedia('+15551234567', media);
    expect(result.success).toBe(false);
  });

  it('handles media with optional fields', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const media = {
      path: '/tmp/media.png',
      mimeType: 'image/png',
      filename: 'image.png',
      url: 'https://example.com/media.png',
    };
    const result = await adapter.sendMedia('+15551234567', media, 'Caption');
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('WHATSAPP_PROVIDER_NOT_CONFIGURED');
  });
});

describe('UnconfiguredWhatsAppAdapter — getMessageStatus', () => {
  it('returns UNKNOWN instead of throwing', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const status = await adapter.getMessageStatus('wamid.any');
    expect(status).toBe('UNKNOWN');
  });

  it('does not return SENT or DELIVERED', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const status = await adapter.getMessageStatus('wamid.any');
    expect(status).not.toBe('SENT');
    expect(status).not.toBe('DELIVERED');
  });
});

describe('UnconfiguredWhatsAppAdapter — connection and verification', () => {
  it('getStatus returns DISCONNECTED', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    expect(await adapter.getStatus()).toBe('DISCONNECTED');
  });

  it('connect does not throw', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    await expect(adapter.connect()).resolves.toBeUndefined();
  });

  it('disconnect does not throw', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    await expect(adapter.disconnect()).resolves.toBeUndefined();
  });

  it('verifyConnection returns NOT_CONFIGURED', async () => {
    const adapter = new UnconfiguredWhatsAppAdapter();
    const result = await adapter.verifyConnection();
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('NOT_CONFIGURED');
  });
});
