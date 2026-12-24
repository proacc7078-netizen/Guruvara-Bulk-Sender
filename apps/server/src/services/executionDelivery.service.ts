import { PrismaClient } from '@prisma/client';
import { WhatsAppAdapter, SendResult, MediaPayload } from './whatsapp/types';
import { whatsappProviderRegistry } from './whatsapp';
import {
  getWhatsAppMaxRetries,
  get429FallbackCooldownMs,
  get409SessionCooldownMs,
  getMaxCooldownMs,
} from './whatsapp/config';
import { recordAudit } from './audit.service';
import { calculateNextAttemptAt, shouldRetry } from './whatsapp/retry';
import { buildPublicMediaUrl } from './publicMedia.service';
import { reconcileUnmatchedWebhookEvents, resolveDeliveryStatus } from './whatsapp/whatsappWebhook.service';
import { evaluateDeliveryGate } from './deliveryGate.service';
import { registerInFlightClaim, settleInFlightInTx } from './globalStop.service';
import { isRestoreActive } from './backup/restoreGuard.service';
import { validateLateSuccessReconciliation } from '../utils/recipientStateMachine';
import { updateProviderCircuitBreaker, executeRecoveryProbe } from './cooldown.service';

class ClaimConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaimConflictError';
  }
}

interface BlockedSendResult {
  success: false;
  errorCode: string;
  errorMessage?: string;
  executionRecipientId: string;
  retryScheduled: false;
  stopBatch: boolean;
}

type ClaimOutcome = { blocked: BlockedSendResult } | { inFlightId: string };

interface SendOutcome {
  success: boolean;
  providerMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  executionRecipientId: string;
  retryScheduled?: boolean;
  stopBatch?: boolean;
}

const DELIVERY_WORKER_ID = 'execution-delivery-service';

function isBusyOrConflict(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return code === 'P2034' || /database is locked|SQLITE_BUSY|transaction.*conflict/i.test(message);
}

/**
 * Phase 6.0D — infers the media MIME type from the snapshot's file extension.
 * The immutable execution snapshot stores only mediaPath (no mimeType), so the
 * extension is the immutable source available at delivery time. Falls back to
 * a safe generic type; Meta validates the real content on upload.
 */
const MEDIA_MIME_BY_EXTENSION: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

function inferMediaMimeType(mediaPath: string): string {
  const dot = mediaPath.lastIndexOf('.');
  const ext = dot >= 0 ? mediaPath.slice(dot).toLowerCase() : '';
  return MEDIA_MIME_BY_EXTENSION[ext] || 'application/octet-stream';
}

/**
 * Provider-independent execution delivery service for sending ONE CampaignExecutionRecipient.
 *
 * This service:
 * - loads the existing immutable execution snapshot
 * - uses the snapshot recipient phone number
 * - uses the snapshot message body
 * - calls WhatsAppAdapter.sendText() / sendMedia()
 * - never reloads mutable Campaign/Message data for the actual send
 * - returns a sanitized provider-independent result
 * - handles retry scheduling for transient failures
 * - applies a persistent UNCERTAIN mark when the outcome is unknown (crash /
 *   DB-write failure after provider acceptance) so the recipient is never
 *   silently reset to PENDING and re-sent.
 *
 * `prisma` is injected so tests use their isolated test Prisma client and never
 * the main database. Production callers construct with the shared PrismaClient.
 */
export class ExecutionDeliveryService {
  constructor(private readonly prisma: PrismaClient) {}

  private async claimRecipientForSend(params: {
    executionId: string;
    recipientId: string;
    campaignId: string;
    allowRepeat: boolean;
  }): Promise<ClaimOutcome> {
    const { executionId, recipientId, campaignId, allowRepeat } = params;
    const executionRecipientId = `${executionId}:${recipientId}`;

    // Phase 4.4 restore gate, before any claim transaction: while a restore
    // owns the database nothing may be claimed, attempt-counted or sent.
    // Blocked with stopBatch so a worker cycle halts instead of walking the
    // recipient list against a refused guard.
    if (isRestoreActive()) {
      return {
        blocked: {
          success: false,
          errorCode: 'RESTORE_IN_PROGRESS',
          errorMessage: 'Database restore in progress.',
          executionRecipientId,
          retryScheduled: false,
          stopBatch: true,
        },
      };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const gate = await evaluateDeliveryGate({ executionId, recipientId, client: tx });

          if (!gate.allowed) {
            const code = gate.code ?? 'PROVIDER_UNAVAILABLE';
            const blocked = (stopBatch: boolean): ClaimOutcome => ({
              blocked: {
                success: false,
                errorCode: code,
                errorMessage: gate.reason,
                executionRecipientId,
                retryScheduled: false,
                stopBatch,
              },
            });

            if (code === 'CONSENT_REQUIRED' || code === 'SUPPRESSED') {
              await tx.campaignExecutionRecipient.updateMany({
                where: { executionId, recipientId, status: { in: ['PENDING', 'FAILED'] }, providerMessageId: null },
                data: { status: 'EXPIRED', errorCode: code, errorMessage: gate.reason, nextAttemptAt: null },
              });
              return blocked(false);
            }

            if (code === 'DUPLICATE_DELIVERY') {
              const row = await tx.campaignExecutionRecipient.findUnique({
                where: { executionId_recipientId: { executionId, recipientId } },
                select: { status: true, providerMessageId: true },
              });
              if (row?.providerMessageId) {
                await tx.campaignExecutionRecipient.updateMany({
                  where: {
                    executionId,
                    recipientId,
                    status: { in: ['PENDING', 'SENDING', 'RUNNING', 'FAILED'] },
                    providerMessageId: { not: null },
                  },
                  data: { status: 'UNCERTAIN', errorCode: code, errorMessage: gate.reason, nextAttemptAt: null },
                });
                return blocked(false);
              }
              if (row?.status === 'PENDING' || row?.status === 'FAILED') {
                await tx.campaignExecutionRecipient.updateMany({
                  where: { executionId, recipientId, status: { in: ['PENDING', 'FAILED'] }, providerMessageId: null },
                  data: { status: 'EXPIRED', errorCode: code, errorMessage: gate.reason, nextAttemptAt: null },
                });
              }
              return blocked(false);
            }

            if (code === 'AMBIGUOUS' || code === 'RECIPIENT_INELIGIBLE') {
              // AMBIGUOUS and RECIPIENT_INELIGIBLE are safety-critical blocks that
              // must throw to prevent any silent delivery attempts. The transaction
              // rolls back, leaving the recipient unchanged (AMBIGUOUS stays AMBIGUOUS,
              // attemptCount stays 0).
              const err = new Error(gate.reason);
              (err as any).code = code;
              throw err;
            }

            return blocked(true);
          }

          const registration = await registerInFlightClaim(tx, {
            executionId,
            recipientId,
            campaignId,
            workerId: DELIVERY_WORKER_ID,
            allowRepeat,
          });

          if (!registration.ok) {
            if (registration.reason === 'GLOBAL_STOP') {
              return {
                blocked: {
                  success: false,
                  errorCode: 'GLOBAL_STOP',
                  errorMessage: 'Global sending stop is active.',
                  executionRecipientId,
                  retryScheduled: false,
                  stopBatch: true,
                },
              };
            }
            return {
              blocked: {
                success: false,
                errorCode: 'DUPLICATE_DELIVERY',
                errorMessage: 'Recipient already claimed by another execution; provider was not called.',
                executionRecipientId,
                retryScheduled: false,
                stopBatch: false,
              },
            };
          }

          const sendingUpdate = await tx.campaignExecutionRecipient.updateMany({
            where: { executionId, recipientId, status: { in: ['PENDING', 'FAILED'] }, providerMessageId: null },
            data: { status: 'SENDING', attemptCount: { increment: 1 } },
          });

          if (sendingUpdate.count === 0) {
            throw new ClaimConflictError('Recipient is no longer claimable');
          }

          return { inFlightId: registration.id };
        });
      } catch (error) {
        if (error instanceof ClaimConflictError) {
          return {
            blocked: {
              success: false,
              errorCode: 'DUPLICATE_DELIVERY',
              errorMessage: 'Recipient claim lost to a concurrent send; provider was not called.',
              executionRecipientId,
              retryScheduled: false,
              stopBatch: false,
            },
          };
        }
        if (isBusyOrConflict(error) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }

    throw new Error('Recipient claim transaction did not complete');
  }

  private async abortClaimedSend(params: {
    executionId: string;
    recipientId: string;
    campaignId: string;
    allowRepeat: boolean;
    preClaimAttemptCount: number;
    claimedAttemptCount: number;
    blockedCode: 'GLOBAL_STOP' | 'PROVIDER_AUTH_FAILED' | 'RESTORE_IN_PROGRESS';
    blockedMessage: string;
    latchProviderAuthFailed?: boolean;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      if (params.latchProviderAuthFailed) {
        await tx.providerState.upsert({
          where: { id: 'singleton' },
          create: { id: 'singleton', providerAuthFailed: true },
          update: { providerAuthFailed: true },
        });
      }
      // For terminal auth failures (401/403), mark as FAILED. For other blocks
      // (STOP, restore), keep as PENDING so they can be retried after the
      // blocking condition clears.
      const isTerminalAuthFailure = params.blockedCode === 'PROVIDER_AUTH_FAILED';
      const updated = await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId: params.executionId,
          recipientId: params.recipientId,
          status: { in: ['SENDING', 'RUNNING'] },
          providerMessageId: null,
          attemptCount: params.claimedAttemptCount,
        },
        data: {
          status: isTerminalAuthFailure ? 'FAILED' : 'PENDING',
          attemptCount: isTerminalAuthFailure ? params.claimedAttemptCount : params.preClaimAttemptCount,
          errorCode: params.blockedCode,
          errorMessage: params.blockedMessage,
          nextAttemptAt: null,
        },
      });
      await settleInFlightInTx(tx, params.executionId, params.recipientId, 'FAILED');
      if (updated.count === 1 && !params.allowRepeat) {
        await tx.recipientSendClaim.deleteMany({
          where: {
            campaignId: params.campaignId,
            recipientId: params.recipientId,
            executionId: params.executionId,
          },
        });
      }
    });
  }

  private async settleSuccessOutcome(params: {
    executionId: string;
    recipientId: string;
    executionRecipientId: string;
    providerMessageId?: string;
  }): Promise<SendOutcome> {
    const { executionId, recipientId } = params;
    const providerMessageId =
      typeof params.providerMessageId === 'string' && params.providerMessageId.trim()
        ? params.providerMessageId
        : undefined;
    return this.prisma.$transaction(async (tx) => {
      const fresh = await tx.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId, recipientId } },
        select: {
          status: true, sentAt: true, deliveredAt: true, readAt: true,
          providerMessageId: true, errorCode: true, errorMessage: true,
        },
      });
      if (!fresh) {
        throw new Error('Execution recipient not found during settlement');
      }
      const now = new Date();
      const successResult: SendOutcome = {
        success: true,
        providerMessageId,
        executionRecipientId: params.executionRecipientId,
        retryScheduled: false,
      };

      if (fresh.status === 'FAILED' && fresh.errorCode === 'OPERATOR_RESOLVED_FAILED') {
        const guard = validateLateSuccessReconciliation({
          status: fresh.status,
          errorCode: fresh.errorCode,
          providerMessageId: providerMessageId ?? null,
        });
        if (guard.ok && providerMessageId) {
          await tx.campaignExecutionRecipient.updateMany({
            where: { executionId, recipientId, status: 'FAILED', errorCode: 'OPERATOR_RESOLVED_FAILED' },
            data: {
              status: 'SENT',
              providerMessageId,
              sentAt: fresh.sentAt ?? now,
              errorCode: null,
              nextAttemptAt: null,
            },
          });
          await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
          await recordAudit('LATE_SUCCESS_RECONCILED', undefined, {
            executionId,
            recipientId,
            providerMessageId,
            previousStatus: 'FAILED',
          }, tx);
        } else {
          await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
        }
        return successResult;
      }

      if (fresh.status === 'FAILED' || fresh.status === 'EXPIRED') {
        if (!fresh.providerMessageId && providerMessageId) {
          await tx.campaignExecutionRecipient.updateMany({
            where: { executionId, recipientId, status: fresh.status },
            data: { providerMessageId },
          });
        }
        await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
        return successResult;
      }

      const settledStatus = resolveDeliveryStatus({
        status: fresh.status === 'UNCERTAIN' || fresh.status === 'AMBIGUOUS' ? 'SENT' : fresh.status,
        sentAt: fresh.sentAt ?? now,
        deliveredAt: fresh.deliveredAt,
        readAt: fresh.readAt,
      }).status;
      await tx.campaignExecutionRecipient.updateMany({
        where: { executionId, recipientId, status: fresh.status },
        data: {
          status: settledStatus,
          ...(providerMessageId ? { providerMessageId } : {}),
          errorCode: null,
          errorMessage: null,
          nextAttemptAt: null,
          sentAt: fresh.sentAt ?? now,
        },
      });
      await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
      return successResult;
    });
  }

  private async settleUncertainOutcome(params: {
    executionId: string;
    recipientId: string;
    executionRecipientId: string;
    errorCode: string;
    returnErrorCode?: string;
    errorMessage?: string;
    providerMessageId?: string;
    latchProviderAuthFailed?: boolean;
    holdReason?: string;
    claimedAttemptCount: number;
  }): Promise<SendOutcome> {
    const { executionId, recipientId } = params;
    return this.prisma.$transaction(async (tx) => {
      if (params.latchProviderAuthFailed) {
        await tx.providerState.upsert({
          where: { id: 'singleton' },
          create: { id: 'singleton', providerAuthFailed: true },
          update: { providerAuthFailed: true },
        });
      }
      if (params.holdReason) {
        await tx.campaignExecution.update({
          where: { id: executionId },
          data: { holdReason: params.holdReason, holdAt: new Date(), holdActorId: null },
        });
      }
      const updated = await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId,
          recipientId,
          status: { in: ['SENDING', 'RUNNING'] },
          attemptCount: params.claimedAttemptCount,
        },
        data: {
          status: 'UNCERTAIN',
          ...(params.providerMessageId ? { providerMessageId: params.providerMessageId } : {}),
          errorCode: params.errorCode,
          errorMessage: params.errorMessage,
          nextAttemptAt: null,
        },
      });
      if (updated.count === 0 && params.providerMessageId) {
        // The row already moved on (e.g. operator resolution raced the
        // settlement, or a prior settlement attempt committed): never
        // overwrite its status/error evidence, but preserve the provider
        // message ID when none is stored yet so later webhook events and
        // operator reconciliation can still match this recipient.
        await tx.campaignExecutionRecipient.updateMany({
          where: {
            executionId,
            recipientId,
            providerMessageId: null,
          },
          data: { providerMessageId: params.providerMessageId },
        });
      }
      await settleInFlightInTx(tx, executionId, recipientId, 'AMBIGUOUS');
      return {
        success: false,
        errorCode: params.returnErrorCode ?? params.errorCode,
        errorMessage: params.errorMessage,
        executionRecipientId: params.executionRecipientId,
        retryScheduled: false,
        stopBatch: true,
      };
    });
  }

  private async settleAmbiguousOutcome(params: {
    executionId: string;
    recipientId: string;
    executionRecipientId: string;
    errorCode: string;
    errorMessage?: string;
    providerMessageId?: string;
    holdReason?: string;
    claimedAttemptCount: number;
  }): Promise<SendOutcome> {
    const { executionId, recipientId } = params;
    return this.prisma.$transaction(async (tx) => {
      if (params.holdReason) {
        await tx.campaignExecution.update({
          where: { id: executionId },
          data: { holdReason: params.holdReason, holdAt: new Date(), holdActorId: null },
        });
      }
      const updated = await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId,
          recipientId,
          status: { in: ['SENDING', 'RUNNING'] },
          attemptCount: params.claimedAttemptCount,
        },
        data: {
          status: 'AMBIGUOUS',
          ...(params.providerMessageId ? { providerMessageId: params.providerMessageId } : {}),
          errorCode: params.errorCode,
          errorMessage: params.errorMessage,
          nextAttemptAt: null,
        },
      });
      if (updated.count === 0 && params.providerMessageId) {
        await tx.campaignExecutionRecipient.updateMany({
          where: {
            executionId,
            recipientId,
            providerMessageId: null,
          },
          data: { providerMessageId: params.providerMessageId },
        });
      }
      await settleInFlightInTx(tx, executionId, recipientId, 'AMBIGUOUS');
      return {
        success: false,
        errorCode: params.errorCode,
        errorMessage: params.errorMessage,
        executionRecipientId: params.executionRecipientId,
        retryScheduled: false,
        stopBatch: true,
      };
    });
  }

  private async settleDefinitiveOutcome(params: {
    executionId: string;
    recipientId: string;
    campaignId: string;
    allowRepeat: boolean;
    executionRecipientId: string;
    status: 'PENDING' | 'FAILED';
    errorCode?: string;
    errorMessage?: string;
    holdReason?: string;
    nextAttemptAt?: Date | null;
    claimedAttemptCount: number;
  }): Promise<SendOutcome> {
    const { executionId, recipientId } = params;
    return this.prisma.$transaction(async (tx) => {
      if (params.holdReason) {
        await tx.campaignExecution.update({
          where: { id: executionId },
          data: { holdReason: params.holdReason, holdAt: new Date(), holdActorId: null },
        });
      }
      const updated = await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId,
          recipientId,
          status: { in: ['SENDING', 'RUNNING'] },
          attemptCount: params.claimedAttemptCount,
        },
        data: {
          status: params.status,
          errorCode: params.errorCode,
          errorMessage: params.errorMessage,
          nextAttemptAt: params.nextAttemptAt ?? null,
        },
      });
      await settleInFlightInTx(tx, executionId, recipientId, 'FAILED');
      if (updated.count === 1 && !params.allowRepeat) {
        await tx.recipientSendClaim.deleteMany({
          where: {
            campaignId: params.campaignId,
            recipientId: params.recipientId,
            executionId: params.executionId,
          },
        });
      }
      return {
        success: false,
        errorCode: params.errorCode,
        errorMessage: params.errorMessage,
        executionRecipientId: params.executionRecipientId,
        retryScheduled: params.status === 'PENDING',
        stopBatch: true,
      };
    });
  }

  private async applyProviderCooldown(reason: '429' | '409', configuredMs: number): Promise<void> {
    const cooldownMs = Math.min(Math.max(0, configuredMs), getMaxCooldownMs());
    const expiresAt = new Date(Date.now() + cooldownMs);

    await this.prisma.providerState.upsert({
      where: { id: 'singleton' },
      create: {
        id: 'singleton',
        cooldownReason: reason,
        cooldownExpiresAt: expiresAt,
        cooldownRetryAfterSeconds: null,
      },
      update: {
        cooldownReason: reason,
        cooldownExpiresAt: expiresAt,
        cooldownRetryAfterSeconds: null,
      },
    });
  }

  /**
   * Sends a single CampaignExecutionRecipient via the WhatsApp provider.
   * 
   * @param executionRecipientId The ID of the CampaignExecutionRecipient to send
   * @returns Promise containing the send result and updated recipient record
   */
  async sendExecutionRecipient(
    executionRecipientId: string
  ): Promise<{
    success: boolean;
    providerMessageId?: string;
    errorCode?: string;
    errorMessage?: string;
    executionRecipientId: string;
    retryScheduled?: boolean;
    stopBatch?: boolean;
    metaError?: {
      code?: number | string;
      type?: string;
      message?: string;
      httpStatus?: number;
    };
  }> {
    // Parse the executionRecipientId which should be in the format "executionId:recipientId"
    // This is how Prisma represents composite IDs in the API
    const [executionId, recipientId] = executionRecipientId.split(':');
    
    if (!executionId || !recipientId) {
      throw new Error(`Invalid execution recipient ID format: ${executionRecipientId}`);
    }

    // Load the execution recipient with its execution snapshot data
    const executionRecipient = await this.prisma.campaignExecutionRecipient.findUnique({
      where: {
        executionId_recipientId: {
          executionId,
          recipientId,
        },
      },
      include: {
        execution: true,
      },
    });

    if (!executionRecipient) {
      throw new Error(`Execution recipient not found: ${executionRecipientId}`);
    }

    // Recipient-state, consent, suppression, duplicate, execution-state and
    // provider-eligibility rules are enforced by evaluateDeliveryGate inside
    // the atomic claim transaction below (claimRecipientForSend).

    // Phase 7.4 — no provider-specific branching here: the adapter comes from
    // the registry inside the try block below, which returns whatever
    // WHATSAPP_PROVIDER selects (the OpenWA adapter for WHATSAPP_PROVIDER=openwa,
    // the official Meta Cloud API adapter, or the safe unconfigured adapter).
    // This delivery path stays provider-independent.

    // Use the snapshot data from the execution
    const whatsappNumber = executionRecipient.whatsappNumber;
    const messageBody = executionRecipient.execution.messageBody;

    // Validate snapshot data
    if (!whatsappNumber || !whatsappNumber.trim()) {
      throw new Error('Invalid snapshot: missing whatsappNumber');
    }

    if (!messageBody || !messageBody.trim()) {
      throw new Error('Invalid snapshot: missing messageBody');
    }

    const whatsAppAdapter: WhatsAppAdapter = whatsappProviderRegistry.getAdapter();
    const snapshotMediaPath = (executionRecipient.execution.mediaPath ?? '').trim();
    const mediaPayload: MediaPayload | null = snapshotMediaPath
      ? {
          path: snapshotMediaPath,
          url: executionRecipient.execution.mediaId ? buildPublicMediaUrl(executionRecipient.execution.mediaId) ?? undefined : undefined,
          mimeType: inferMediaMimeType(snapshotMediaPath),
        }
      : null;
    const maxRetries = getWhatsAppMaxRetries();
    const preClaimAttemptCount = executionRecipient.attemptCount;
    const claimedAttemptCount = preClaimAttemptCount + 1;

    const claimOutcome = await this.claimRecipientForSend({
      executionId,
      recipientId,
      campaignId: executionRecipient.execution.campaignId,
      allowRepeat: executionRecipient.execution.allowRepeat,
    });

    if ('blocked' in claimOutcome) {
      return claimOutcome.blocked;
    }

    // In-flight record registered inside the claim transaction.
    void claimOutcome.inFlightId;

    let finalBlockCode: 'GLOBAL_STOP' | 'PROVIDER_AUTH_FAILED' | 'RESTORE_IN_PROGRESS' | null = null;
    // Phase 4.4 final recheck: a restore may have flipped the guard between
    // the claim transaction and the provider call. The claimed send is then
    // aborted pre-invocation exactly like a STOP landing at the same point:
    // attempt restored, claim released, in-flight settled, provider never
    // called.
    if (isRestoreActive()) {
      finalBlockCode = 'RESTORE_IN_PROGRESS';
    } else {
      try {
        const stopRow = await this.prisma.globalStop.findUnique({
          where: { id: 'singleton' },
          select: { active: true },
        });
        if (stopRow?.active) {
          finalBlockCode = 'GLOBAL_STOP';
        } else {
          const providerStateRow = await this.prisma.providerState.findUnique({
            where: { id: 'singleton' },
            select: { providerAuthFailed: true },
          });
          if (providerStateRow?.providerAuthFailed) {
            finalBlockCode = 'PROVIDER_AUTH_FAILED';
          }
        }
      } catch {
        finalBlockCode = 'GLOBAL_STOP';
      }
    }

    if (finalBlockCode) {
      const blockedMessage =
        finalBlockCode === 'GLOBAL_STOP'
          ? 'Global sending stop is active.'
          : finalBlockCode === 'RESTORE_IN_PROGRESS'
            ? 'Database restore in progress.'
            : 'Provider authentication has failed.';
      await this.abortClaimedSend({
        executionId,
        recipientId,
        campaignId: executionRecipient.execution.campaignId,
        allowRepeat: executionRecipient.execution.allowRepeat,
        preClaimAttemptCount,
        claimedAttemptCount,
        blockedCode: finalBlockCode,
        blockedMessage,
      });
      return {
        success: false,
        errorCode: finalBlockCode,
        errorMessage: blockedMessage,
        executionRecipientId,
        retryScheduled: false,
        stopBatch: true,
      };
    }

    let providerInvoked = false;
    let providerMessageIdFromResult: string | undefined;
    try {
      providerInvoked = true;
      const sendResult: SendResult = mediaPayload
        ? await whatsAppAdapter.sendMedia(
            whatsappNumber.trim(),
            mediaPayload,
            messageBody.trim()
          )
        : await whatsAppAdapter.sendText(
            whatsappNumber.trim(),
            messageBody.trim()
          );
      providerMessageIdFromResult = sendResult.providerMessageId;

      if (sendResult.success) {
        const outcome = await this.settleSuccessOutcome({
          executionId,
          recipientId,
          executionRecipientId,
          providerMessageId: sendResult.providerMessageId,
        });
        // A webhook may have arrived while the provider call was in flight,
        // before providerMessageId was committed; it was stored durably as
        // unmatched. Now that the ID exists, replay it (idempotent,
        // stronger-evidence preserving). Failure here only delays replay
        // to the worker sweep — the settlement outcome already committed.
        if (sendResult.providerMessageId) {
          try {
            await reconcileUnmatchedWebhookEvents(sendResult.providerMessageId);
          } catch (error) {
            console.error('Failed to reconcile stored unmatched webhook events after settlement:', error);
          }
        }
        return outcome;
      }

      // Failure - classify and handle based on HTTP status and error type
      const httpStatus = sendResult.metaError?.httpStatus;
      const providerMessageIdPresent =
        typeof sendResult.providerMessageId === 'string' && sendResult.providerMessageId.trim().length > 0;
      const baseSettlement = {
        executionId,
        recipientId,
        campaignId: executionRecipient.execution.campaignId,
        allowRepeat: executionRecipient.execution.allowRepeat,
        executionRecipientId,
        claimedAttemptCount,
      };

      if (httpStatus === 401 || httpStatus === 403) {
        if (providerMessageIdPresent) {
          return this.settleUncertainOutcome({
            ...baseSettlement,
            errorCode: 'PROVIDER_AUTH_FAILED',
            errorMessage: sendResult.errorMessage,
            providerMessageId: sendResult.providerMessageId,
            latchProviderAuthFailed: true,
          });
        }
        await this.abortClaimedSend({
          ...baseSettlement,
          preClaimAttemptCount,
          blockedCode: 'PROVIDER_AUTH_FAILED',
          blockedMessage: sendResult.errorMessage ?? 'Provider authentication failed.',
          latchProviderAuthFailed: true,
        });
        // Write PROVIDER_AUTH_BLOCKED audit record
        await recordAudit('PROVIDER_AUTH_BLOCKED', undefined, {
          httpStatus,
          errorMessage: sendResult.errorMessage,
          executionId,
          recipientId,
        }, this.prisma);
        return {
          success: false,
          errorCode: 'PROVIDER_AUTH_FAILED',
          errorMessage: sendResult.errorMessage,
          executionRecipientId,
          retryScheduled: false,
          stopBatch: true,
        };
      }

      if (providerMessageIdPresent) {
        return this.settleUncertainOutcome({
          ...baseSettlement,
          errorCode: sendResult.errorCode ?? 'WHATSAPP_SEND_FAILED',
          errorMessage: sendResult.errorMessage,
          providerMessageId: sendResult.providerMessageId,
        });
      }

      // --- 429: rate limit ---
      if (httpStatus === 429) {
        await this.applyProviderCooldown('429', get429FallbackCooldownMs());
        await updateProviderCircuitBreaker(false, httpStatus, this.prisma);
        if (shouldRetry(claimedAttemptCount, maxRetries)) {
          return this.settleDefinitiveOutcome({
            ...baseSettlement,
            status: 'PENDING',
            errorCode: sendResult.errorCode,
            errorMessage: sendResult.errorMessage,
            nextAttemptAt: calculateNextAttemptAt(claimedAttemptCount),
          });
        }
        return this.settleDefinitiveOutcome({
          ...baseSettlement,
          status: 'FAILED',
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
          nextAttemptAt: null,
        });
      }

      // --- 409: session not ready ---
      if (httpStatus === 409) {
        await this.applyProviderCooldown('409', get409SessionCooldownMs());
        await updateProviderCircuitBreaker(false, httpStatus, this.prisma);
        if (shouldRetry(claimedAttemptCount, maxRetries)) {
          return this.settleDefinitiveOutcome({
            ...baseSettlement,
            status: 'PENDING',
            errorCode: sendResult.errorCode,
            errorMessage: sendResult.errorMessage,
            nextAttemptAt: calculateNextAttemptAt(claimedAttemptCount),
          });
        }
        return this.settleDefinitiveOutcome({
          ...baseSettlement,
          status: 'FAILED',
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
          nextAttemptAt: null,
        });
      }

      // --- Unknown 4xx (except 401/403/429/409) ---
      // These are typically malformed requests, invalid recipients, etc.
      // They are non-retryable and should trigger a persistent execution hold
      // so an operator can investigate before any retry is attempted.
      if (httpStatus && httpStatus >= 400 && httpStatus < 500) {
        return this.settleDefinitiveOutcome({
          ...baseSettlement,
          status: 'FAILED',
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
          holdReason: 'UNKNOWN_ERROR',
          nextAttemptAt: null,
        });
      }

      // --- 5xx / transport errors / unknown errors ---
      // These are potentially retryable but may leave the message in an
      // ambiguous state (provider may or may not have accepted it).
      // Phase C: transport-uncertain 5xx outcomes trigger a persistent
      // execution hold and mark the recipient AMBIGUOUS — no automatic retry.
      if (httpStatus && httpStatus >= 500 && httpStatus < 600) {
        await updateProviderCircuitBreaker(false, httpStatus, this.prisma);
        return this.settleAmbiguousOutcome({
          ...baseSettlement,
          errorCode: sendResult.errorCode ?? 'WHATSAPP_SEND_FAILED',
          errorMessage: sendResult.errorMessage,
          holdReason: 'TRANSPORT_AMBIGUOUS',
        });
      }

      if (
        sendResult.errorCode === 'WHATSAPP_PROVIDER_NOT_CONFIGURED' ||
        sendResult.errorCode === 'WHATSAPP_CONFIGURATION_INVALID'
      ) {
        return this.settleDefinitiveOutcome({
          ...baseSettlement,
          status: 'FAILED',
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
          nextAttemptAt: null,
        });
      }

      const uncertainOutcome = await this.settleUncertainOutcome({
        ...baseSettlement,
        errorCode: sendResult.errorCode ?? 'WHATSAPP_PROVIDER_UNAVAILABLE',
        returnErrorCode: 'TRANSPORT_AMBIGUOUS',
        errorMessage: sendResult.errorMessage,
        holdReason: 'TRANSPORT_AMBIGUOUS',
      });
      // Update circuit breaker for transport/unknown failures
      await updateProviderCircuitBreaker(false, httpStatus ?? 0, this.prisma);
      // Supplementary post-settlement audit: the outcome above is already
      // durably committed, so an audit failure here must be logged and
      // surfaced, never thrown over the committed outcome.
      try {
        await recordAudit('EXECUTION_HOLD_APPLIED', undefined, {
          executionId,
          holdReason: 'TRANSPORT_AMBIGUOUS',
          httpStatus,
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
        }, this.prisma);
      } catch (error) {
        console.error('Failed to record EXECUTION_HOLD_APPLIED audit after uncertain settlement:', error);
      }
      return uncertainOutcome;
    } catch (error) {
      if (!providerInvoked) {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
      const outcome = await this.settleUncertainOutcome({
        executionId,
        recipientId,
        executionRecipientId,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        returnErrorCode: 'TRANSPORT_AMBIGUOUS',
        errorMessage,
        providerMessageId: providerMessageIdFromResult,
        holdReason: 'TRANSPORT_AMBIGUOUS',
        claimedAttemptCount,
      }).catch(() => {
        throw error;
      });
      // Update circuit breaker for exception during provider call
      await updateProviderCircuitBreaker(false, 0);
      // Supplementary post-settlement audit: the uncertain outcome (status,
      // hold, claim retention) is already durably committed above. An audit
      // failure here must not escape over that committed outcome — log it
      // loudly and return the handled failure outcome instead.
      try {
        await recordAudit('EXECUTION_HOLD_APPLIED', undefined, {
          executionId,
          holdReason: 'TRANSPORT_AMBIGUOUS',
          errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
          errorMessage,
        }, this.prisma);
      } catch (auditError) {
        console.error('Failed to record EXECUTION_HOLD_APPLIED audit after uncertain settlement:', auditError);
      }
      return outcome;
    }
  }
}