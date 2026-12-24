import { WhatsAppAdapter, ConnectionStatus, SendResult, MediaPayload, MessageStatus, WhatsAppVerificationResult } from './types';

export interface MockAdapterConfig {
  defaultResponse?: SendResult;
  recipientResponses?: Map<string, SendResult>;
  attemptResponses?: Map<number, SendResult>;
  crashAfterAccept?: boolean;
  networkDelayMs?: number;
  verifyConnectionResult?: WhatsAppVerificationResult;
  trackCalls?: boolean;
}

export interface MockCallRecord {
  method: 'sendText' | 'sendMedia' | 'verifyConnection' | 'getStatus' | 'connect' | 'disconnect' | 'getMessageStatus';
  args: unknown[];
  timestamp: Date;
  result?: SendResult | WhatsAppVerificationResult | ConnectionStatus | MessageStatus;
  error?: Error;
}

export class MockWhatsAppAdapter implements WhatsAppAdapter {
  private config: Required<MockAdapterConfig>;
  private connectionState: ConnectionStatus = 'DISCONNECTED';
  private callHistory: MockCallRecord[] = [];
  private attemptCounter = 0;

  constructor(config: MockAdapterConfig = {}) {
    this.config = {
      defaultResponse: config.defaultResponse ?? { success: true, providerMessageId: 'wamid.mock.' + Date.now() },
      recipientResponses: config.recipientResponses ?? new Map(),
      attemptResponses: config.attemptResponses ?? new Map(),
      crashAfterAccept: config.crashAfterAccept ?? false,
      networkDelayMs: config.networkDelayMs ?? 0,
      verifyConnectionResult: config.verifyConnectionResult ?? {
        verified: true, reason: 'VERIFIED', message: 'Mock session is ready', providerStatus: 'ready',
      },
      trackCalls: config.trackCalls ?? true,
    };
  }

  private async delay(): Promise<void> {
    if (this.config.networkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.config.networkDelayMs));
  }

  private recordCall(record: Omit<MockCallRecord, 'timestamp'>): void {
    if (this.config.trackCalls) this.callHistory.push({ ...record, timestamp: new Date() });
  }

  getCallHistory(): MockCallRecord[] { return [...this.callHistory]; }
  clearCallHistory(): void { this.callHistory = []; }
  getAttemptCount(): number { return this.attemptCounter; }
  resetAttemptCounter(): void { this.attemptCounter = 0; }

  setRecipientResponse(recipient: string, response: SendResult): void { this.config.recipientResponses.set(recipient, response); }
  setAttemptResponse(attempt: number, response: SendResult): void { this.config.attemptResponses.set(attempt, response); }
  setCrashAfterAccept(enabled: boolean): void { this.config.crashAfterAccept = enabled; }
  setNetworkDelay(ms: number): void { this.config.networkDelayMs = ms; }
  setVerifyConnectionResult(result: WhatsAppVerificationResult): void { this.config.verifyConnectionResult = result; }

  async getStatus(): Promise<ConnectionStatus> {
    this.recordCall({ method: 'getStatus', args: [], result: this.connectionState });
    return this.connectionState;
  }
  async connect(): Promise<void> { this.recordCall({ method: 'connect', args: [] }); this.connectionState = 'CONNECTED'; }
  async disconnect(): Promise<void> { this.recordCall({ method: 'disconnect', args: [] }); this.connectionState = 'DISCONNECTED'; }
  async verifyConnection(): Promise<WhatsAppVerificationResult> {
    this.recordCall({ method: 'verifyConnection', args: [], result: this.config.verifyConnectionResult });
    await this.delay();
    return this.config.verifyConnectionResult;
  }

  async sendText(recipient: string, message: string): Promise<SendResult> {
    this.attemptCounter++;
    const attemptNumber = this.attemptCounter;
    this.recordCall({ method: 'sendText', args: [recipient, message] });
    await this.delay();
    if (this.config.attemptResponses.has(attemptNumber)) {
      const response = this.config.attemptResponses.get(attemptNumber)!;
      this.recordCall({ method: 'sendText', args: [recipient, message], result: response });
      return response;
    }
    if (this.config.recipientResponses.has(recipient)) {
      const response = this.config.recipientResponses.get(recipient)!;
      this.recordCall({ method: 'sendText', args: [recipient, message], result: response });
      return response;
    }
    const response = { ...this.config.defaultResponse };
    if (this.config.crashAfterAccept && response.success) {
      this.recordCall({ method: 'sendText', args: [recipient, message], result: response, error: new Error('Simulated crash after provider accept') });
      throw new Error('Simulated crash after provider accepted message');
    }
    this.recordCall({ method: 'sendText', args: [recipient, message], result: response });
    return response;
  }

  async sendMedia(recipient: string, media: MediaPayload, caption?: string): Promise<SendResult> {
    this.attemptCounter++;
    const attemptNumber = this.attemptCounter;
    this.recordCall({ method: 'sendMedia', args: [recipient, media, caption] });
    await this.delay();
    if (this.config.attemptResponses.has(attemptNumber)) {
      const response = this.config.attemptResponses.get(attemptNumber)!;
      this.recordCall({ method: 'sendMedia', args: [recipient, media, caption], result: response });
      return response;
    }
    if (this.config.recipientResponses.has(recipient)) {
      const response = this.config.recipientResponses.get(recipient)!;
      this.recordCall({ method: 'sendMedia', args: [recipient, media, caption], result: response });
      return response;
    }
    const response = { ...this.config.defaultResponse, providerMessageId: 'wamid.mock.media.' + Date.now() };
    if (this.config.crashAfterAccept && response.success) {
      this.recordCall({ method: 'sendMedia', args: [recipient, media, caption], result: response, error: new Error('Simulated crash after provider accept') });
      throw new Error('Simulated crash after provider accepted message');
    }
    this.recordCall({ method: 'sendMedia', args: [recipient, media, caption], result: response });
    return response;
  }

  async getMessageStatus(providerMessageId: string): Promise<MessageStatus> {
    this.recordCall({ method: 'getMessageStatus', args: [providerMessageId] });
    return 'UNKNOWN';
  }
  getConfigSummary(): Readonly<{ provider: 'mock' }> { return { provider: 'mock' }; }
}

export function createSuccessfulMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: true, providerMessageId: 'wamid.success.' + Date.now() } });
}
export function createInvalidRecipientMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: false, errorCode: 'WHATSAPP_CONFIGURATION_INVALID', errorMessage: 'Invalid recipient number' } });
}
export function createAuthFailureMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({
    defaultResponse: { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'OpenWA rejected the configured API key (unauthorized).', metaError: { httpStatus: 401 } },
    verifyConnectionResult: { verified: false, reason: 'AUTH_FAILED', message: 'OpenWA rejected the configured API key (unauthorized).', httpStatus: 401 },
  });
}
export function createSessionDisconnectMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({
    defaultResponse: { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'OpenWA session is not ready to send messages.', metaError: { httpStatus: 409 } },
    verifyConnectionResult: { verified: false, reason: 'API_ERROR', message: 'OpenWA session is not ready (status: disconnected).', providerStatus: 'disconnected' },
  });
}
export function createRateLimitMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'OpenWA rate-limited the request.', metaError: { httpStatus: 429 } } });
}
export function createNetworkTimeoutMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'OpenWA API send timed out.' }, networkDelayMs: 20000 });
}
export function createServerErrorMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: false, errorCode: 'WHATSAPP_SEND_FAILED', errorMessage: 'OpenWA API send failed with status 500.', metaError: { httpStatus: 500 } } });
}
export function createDelayedResponseMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: true, providerMessageId: 'wamid.delayed.' + Date.now() }, networkDelayMs: 5000 });
}
export function createCrashAfterAcceptMock(): MockWhatsAppAdapter {
  return new MockWhatsAppAdapter({ defaultResponse: { success: true, providerMessageId: 'wamid.crash.' + Date.now() }, crashAfterAccept: true });
}
export function createRetryableThenSuccessMock(): MockWhatsAppAdapter {
  const adapter = new MockWhatsAppAdapter({ defaultResponse: { success: true, providerMessageId: 'wamid.retry-success.' + Date.now() } });
  adapter.setAttemptResponse(1, { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'Simulated transient provider failure', metaError: { httpStatus: 503 } });
  adapter.setAttemptResponse(2, { success: true, providerMessageId: 'wamid.retry-success.' + Date.now() });
  return adapter;
}
export function verifyNotSent(adapter: MockWhatsAppAdapter, recipient: string): boolean {
  return !adapter.getCallHistory().some((call) => (call.method === 'sendText' || call.method === 'sendMedia') && call.args[0] === recipient);
}
export function verifySentCount(adapter: MockWhatsAppAdapter, recipient: string, expectedCount: number): boolean {
  return adapter.getCallHistory().filter((call) => (call.method === 'sendText' || call.method === 'sendMedia') && call.args[0] === recipient).length === expectedCount;
}
export function getLastSendResult(adapter: MockWhatsAppAdapter, recipient: string): SendResult | undefined {
  const calls = adapter.getCallHistory().filter((call) => (call.method === 'sendText' || call.method === 'sendMedia') && call.args[0] === recipient);
  if (calls.length === 0) return undefined;
  return calls[calls.length - 1].result as SendResult;
}