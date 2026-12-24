import { PrismaClient } from '@prisma/client';

export interface SessionHealthResult {
  healthy: boolean;
  reason: 'VERIFIED' | 'AUTH_FAILED' | 'SESSION_NOT_READY' | 'NETWORK_ERROR' | 'CONFIG_INVALID' | 'RATE_LIMITED';
  message: string;
  httpStatus?: number;
}

export interface CampaignProtectionResult {
  paused: boolean;
  reason?: string;
  executionId: string;
}

const CAMPAIGN_PROTECTION_STATUSES = ['PENDING', 'RUNNING', 'PAUSED'] as const;
type CampaignProtectionStatus = (typeof CAMPAIGN_PROTECTION_STATUSES)[number];

export class CampaignProtectionService {
  private static readonly SESSION_CHECK_TIMEOUT_MS = 10000;

  static async checkSessionBeforeStart(
    executionId: string,
    prisma: PrismaClient,
  ): Promise<SessionHealthResult> {
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { id: true, status: true, campaignId: true },
    });

    if (!execution) {
      return { healthy: false, reason: 'CONFIG_INVALID', message: 'Execution not found' };
    }

    if (!CAMPAIGN_PROTECTION_STATUSES.includes(execution.status as CampaignProtectionStatus)) {
      return {
        healthy: false,
        reason: 'CONFIG_INVALID',
        message: `Execution not in a startable state: ${execution.status}`,
      };
    }

    const { whatsappProviderRegistry } = await import('./whatsapp');
    const adapter = whatsappProviderRegistry.getAdapter();

    if (typeof adapter.verifyConnection !== 'function') {
      return {
        healthy: false,
        reason: 'CONFIG_INVALID',
        message: 'Active WhatsApp adapter does not support connection verification',
      };
    }

    const verification = await adapter.verifyConnection();

    if (verification.verified) {
      return {
        healthy: true,
        reason: 'VERIFIED',
        message: 'OpenWA session is ready',
        httpStatus: verification.httpStatus,
      };
    }

    const reasonMap: Record<string, SessionHealthResult['reason']> = {
      'AUTH_FAILED': 'AUTH_FAILED',
      'API_ERROR': 'SESSION_NOT_READY',
      'NETWORK_ERROR': 'NETWORK_ERROR',
      'CONFIG_INVALID': 'CONFIG_INVALID',
    };

    const reason = reasonMap[verification.reason] || 'SESSION_NOT_READY';

    return {
      healthy: false,
      reason,
      message: verification.message,
      httpStatus: verification.httpStatus,
    };
  }

  static async checkSessionBeforeBatch(
    executionId: string,
    prisma: PrismaClient,
  ): Promise<SessionHealthResult> {
    return this.checkSessionBeforeStart(executionId, prisma);
  }

  static async onSessionError(
    executionId: string,
    error: { code: string; message: string; httpStatus?: number },
    prisma: PrismaClient,
  ): Promise<CampaignProtectionResult> {
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { id: true, status: true, campaignId: true },
    });

    if (!execution) {
      return { paused: false, reason: 'Execution not found', executionId };
    }

    if (!CAMPAIGN_PROTECTION_STATUSES.includes(execution.status as CampaignProtectionStatus)) {
      return { paused: false, reason: `Execution not active: ${execution.status}`, executionId };
    }

    const sessionErrorCodes = [
      'WHATSAPP_PROVIDER_UNAVAILABLE',
      'WHATSAPP_CONFIGURATION_INVALID',
    ];

    const isSessionError = sessionErrorCodes.includes(error.code) ||
      (error.httpStatus && (error.httpStatus === 401 || error.httpStatus === 403 || error.httpStatus === 409 || error.httpStatus === 429));

    if (!isSessionError) {
      return { paused: false, reason: 'Not a session-level error', executionId };
    }

    await prisma.campaignExecution.update({
      where: { id: executionId },
      data: {
        status: 'PAUSED',
        errorMessage: `Campaign paused due to session error: ${error.message}`,
      },
    });

    await prisma.auditLog.create({
      data: {
        action: 'CAMPAIGN_PAUSED_SESSION_ERROR',
        metadata: JSON.stringify({
          executionId,
          campaignId: execution.campaignId,
          errorCode: error.code,
          errorMessage: error.message,
          httpStatus: error.httpStatus,
        }),
      },
    });

    return {
      paused: true,
      reason: `Campaign paused: ${error.message}`,
      executionId,
    };
  }

  static async pauseExecution(
    executionId: string,
    reason: string,
    prisma: PrismaClient,
  ): Promise<void> {
    await prisma.campaignExecution.update({
      where: { id: executionId },
      data: {
        status: 'PAUSED',
        errorMessage: reason,
      },
    });

    await prisma.auditLog.create({
      data: {
        action: 'CAMPAIGN_PAUSED_MANUAL',
        metadata: JSON.stringify({ executionId, reason }),
      },
    });
  }

  static async resumeExecution(
    executionId: string,
    approvedBy: string,
    prisma: PrismaClient,
  ): Promise<{ success: boolean; error?: string }> {
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { id: true, status: true, campaignId: true },
    });

    if (!execution) {
      return { success: false, error: 'Execution not found' };
    }

    if (execution.status !== 'PAUSED') {
      return { success: false, error: `Execution not paused: ${execution.status}` };
    }

    const health = await this.checkSessionBeforeStart(executionId, prisma);
    if (!health.healthy) {
      return { success: false, error: `Session not healthy: ${health.message}` };
    }

    await prisma.campaignExecution.update({
      where: { id: executionId },
      data: {
        status: 'RUNNING',
        errorMessage: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        action: 'CAMPAIGN_RESUMED',
        metadata: JSON.stringify({ executionId, approvedBy, campaignId: execution.campaignId }),
      },
    });

    return { success: true };
  }

  static async getProtectionStatus(
    executionId: string,
    prisma: PrismaClient,
  ): Promise<{
    executionId: string;
    status: string;
    paused: boolean;
    sessionHealthy: boolean;
    sessionReason?: string;
  }> {
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { id: true, status: true },
    });

    if (!execution) {
      return {
        executionId,
        status: 'NOT_FOUND',
        paused: false,
        sessionHealthy: false,
        sessionReason: 'Execution not found',
      };
    }

    const paused = execution.status === 'PAUSED';
    const health = await this.checkSessionBeforeStart(executionId, prisma);

    return {
      executionId,
      status: execution.status,
      paused,
      sessionHealthy: health.healthy,
      sessionReason: health.healthy ? undefined : health.message,
    };
  }
}