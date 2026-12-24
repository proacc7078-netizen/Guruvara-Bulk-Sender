import {
  WhatsAppAdapter,
  ConnectionStatus,
  SendResult,
  MediaPayload,
  MessageStatus,
  WhatsAppVerificationResult,
} from './types';

export class UnconfiguredWhatsAppAdapter implements WhatsAppAdapter {
  async getStatus(): Promise<ConnectionStatus> {
    return 'DISCONNECTED';
  }

  async connect(): Promise<void> {
    // No provider to connect; safe no-op matching getStatus().
  }

  async disconnect(): Promise<void> {
    // Safely do nothing if we're not configured
  }

  async sendText(recipient: string, message: string): Promise<SendResult> {
    return {
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_NOT_CONFIGURED',
      errorMessage: 'WhatsApp provider is not configured. Message was not attempted.',
    };
  }

  async sendMedia(
    recipient: string,
    media: MediaPayload,
    caption?: string
  ): Promise<SendResult> {
    return {
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_NOT_CONFIGURED',
      errorMessage: 'WhatsApp provider is not configured. Media was not attempted.',
    };
  }

  async getMessageStatus(providerMessageId: string): Promise<MessageStatus> {
    return 'UNKNOWN';
  }

  async verifyConnection(): Promise<WhatsAppVerificationResult> {
    return {
      verified: false,
      reason: 'NOT_CONFIGURED',
      message: 'WhatsApp provider is not configured.',
    };
  }
}
