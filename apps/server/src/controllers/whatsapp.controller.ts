import { Request, Response, RequestHandler } from 'express';
import { createWhatsAppAdapterForConfig } from '../services/whatsapp/whatsappProvider';
import { isSendingBlocked } from '../services/globalStop.service';
import { checkProviderEligibility } from '../services/cooldown.service';
import { isOfficialProviderConfigured, resolveWhatsAppConfigState, summarizeOpenWAConfig, type WhatsAppOpenWAConfig, type WhatsAppOfficialConfig } from '../services/whatsapp/config';
import { recordAuditSafe } from '../services/audit.service';
import { getActiveRestoreId, isRestoreActive } from '../services/backup/restoreGuard.service';


/**
 * Phase 5.3 — POST /api/whatsapp/send-test (authenticated).
 *
 * TEST NUMBER ONLY. Single text send via OfficialWhatsAppAdapter.
 * Not connected to Campaigns or Messages. Sanitized result only.
 */
export const sendTest: RequestHandler = async (req, res, next) => {
  try {
    // Phase 4.4: no provider call (this endpoint has no claim/in-flight
    // record) may start while a restore owns the database. The HTTP guard
    // already refuses the route in that window; this is the defense-in-depth
    // check for direct/direct-mounted invocations, first thing.
    if (isRestoreActive()) {
      res.status(503).json({
        success: false,
        errorCode: 'RESTORE_IN_PROGRESS',
        errorMessage: 'Database restore in progress. Please retry.',
        restoreId: getActiveRestoreId(),
      });
      return;
    }

    const { rawProvider, config, error } = resolveWhatsAppConfigState();

    if (!config || error || !isOfficialProviderConfigured(config)) {
      if (rawProvider === 'none' || (!config && rawProvider === 'none')) {
        res.status(409).json({
          success: false,
          errorCode: 'WHATSAPP_PROVIDER_NOT_CONFIGURED',
          errorMessage: 'WhatsApp provider is not configured.',
        });
        return;
      }
      res.status(409).json({
        success: false,
        errorCode: 'WHATSAPP_CONFIGURATION_INVALID',
        errorMessage: 'Official WhatsApp provider configuration is incomplete.',
      });
      return;
    }

    // Global STOP enforcement: no provider request (including this test send)
    // may start while the global sending stop is active. Fails closed.
    if (await isSendingBlocked()) {
      res.status(503).json({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Global sending stop is active.',
      });
      return;
    }

    // Provider-level cooldown / circuit-breaker eligibility (fail closed).
    const eligibility = await checkProviderEligibility();
    if (!eligibility.eligible) {
      res.status(503).json({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Provider temporarily unavailable (cooldown or circuit breaker).',
      });
      return;
    }

    const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!to) {
      res.status(400).json({
        success: false,
        errorCode: 'WHATSAPP_CONFIGURATION_INVALID',
        errorMessage: 'Field "to" (recipient phone number) is required.',
      });
      return;
    }
    if (!message) {
      res.status(400).json({
        success: false,
        errorCode: 'WHATSAPP_CONFIGURATION_INVALID',
        errorMessage: 'Field "message" (text body) is required.',
      });
      return;
    }

    const adapter = createWhatsAppAdapterForConfig(config);

    // Final recheck immediately before the provider call: a STOP or provider
    // auth/cooldown latch that landed while this request was being validated
    // must still prevent the test send. Fail closed on any read error.
    let finalBlocked = false;
    let finalBlockCode = 'GLOBAL_STOP';
    try {
      if (await isSendingBlocked()) {
        finalBlocked = true;
        finalBlockCode = 'GLOBAL_STOP';
      } else if (!(await checkProviderEligibility()).eligible) {
        finalBlocked = true;
        finalBlockCode = 'PROVIDER_NOT_ELIGIBLE';
      }
    } catch {
      finalBlocked = true;
      finalBlockCode = 'GLOBAL_STOP';
    }
    if (finalBlocked) {
      recordAuditSafe('WHATSAPP_TEST_SEND_BLOCKED', req, { success: false, errorCode: finalBlockCode });
      res.status(503).json({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Global sending stop is active or provider is not eligible.',
      });
      return;
    }

    const result = await adapter.sendText(to, message);
    // Audit action/result/error code only — never recipient, message content,
    // credentials, or provider identifiers.
    recordAuditSafe('WHATSAPP_TEST_SEND', req, {
      success: result.success,
      errorCode: result.errorCode ?? null,
    });
    if (result.success) {
      res.json(result);
      return;
    }
    const status =
      result.errorCode === 'WHATSAPP_CONFIGURATION_INVALID'
        ? 400
        : result.errorCode === 'WHATSAPP_PROVIDER_UNAVAILABLE'
          ? 502
          : 500;
    res.status(status).json(result);
  } catch (error) {
    next(error);
  }
};

/**
 * Phase 5.2B — GET /api/whatsapp/status (authenticated).
 * Phase 7.1 — extended with the OpenWA (unofficial, opt-in) provider.
 *
 * CONNECTION VERIFICATION ONLY. Never sends a message.
 *
 * Response distinguishes:
 * - provider not configured  -> { configured:false, provider:'none', status, verification:{verified:false,reason:'NOT_CONFIGURED'} }
 * - configured but verification failed (invalid config OR provider auth/network/API failure)
 *                             -> { configured:true, provider:'official'|'openwa', status, config, verification:{verified:false,...} }
 * - configured and API access verified
 *                             -> { configured:true, provider:'official'|'openwa', status:'CONNECTED', config, verification:{verified:true,reason:'VERIFIED'} }
 *
 * No credentials (API keys, access tokens, Authorization headers) are logged
 * or returned. The OpenWA branch reports a masked session id only.
 */
export const getStatus: RequestHandler = async (req, res, next) => {
  try {
    const { rawProvider, config, error } = resolveWhatsAppConfigState();

    // Phase 7.1 — OpenWA (unofficial, opt-in). Reports a safe configuration and
    // connection summary only; it never sends a message and never contacts the
    // OpenWA instance with missing configuration.
    if (rawProvider === 'openwa') {
      if (!config || error || config.provider !== 'openwa') {
        res.json({
          configured: true,
          provider: 'openwa',
          status: 'DISCONNECTED',
          verification: {
            verified: false,
            reason: 'CONFIG_INVALID',
            message: 'OpenWA provider configuration is incomplete.',
          },
        });
        return;
      }

      const openwaConfig: WhatsAppOpenWAConfig = config;
      const adapter = createWhatsAppAdapterForConfig(config);
      const configSummary = adapter.getConfigSummary?.() ?? summarizeOpenWAConfig(openwaConfig);
      const verification = adapter.verifyConnection
        ? await adapter.verifyConnection()
        : {
            verified: false as const,
            reason: 'API_ERROR' as const,
            message: 'Verification is not supported by this provider.',
          };
      const status = verification.verified ? 'CONNECTED' : 'DISCONNECTED';
      res.json({ configured: true, provider: 'openwa', status, config: configSummary, verification });
      return;
    }

    if (!config || error) {
      if (rawProvider === 'none') {
        const adapter = createWhatsAppAdapterForConfig({ provider: 'none' });
        const status = await adapter.getStatus();
        const verification = adapter.verifyConnection
          ? await adapter.verifyConnection()
          : { verified: false as const, reason: 'NOT_CONFIGURED' as const, message: 'WhatsApp provider is not configured.' };
        res.json({ configured: false, provider: 'none', status, verification });
        return;
      }
      // WHATSAPP_PROVIDER=official but required env vars are missing/invalid.
      res.json({
        configured: true,
        provider: 'official',
        status: 'DISCONNECTED',
        verification: {
          verified: false,
          reason: 'CONFIG_INVALID',
          message: 'Official WhatsApp provider configuration is incomplete.',
        },
      });
      return;
    }

    const isOfficial = isOfficialProviderConfigured(config);
    if (!isOfficial) {
      const adapter = createWhatsAppAdapterForConfig(config);
      const status = await adapter.getStatus();
      const verification = adapter.verifyConnection
        ? await adapter.verifyConnection()
        : { verified: false as const, reason: 'NOT_CONFIGURED' as const, message: 'WhatsApp provider is not configured.' };
      res.json({ configured: false, provider: 'none', status, verification });
      return;
    }

    // Official provider configured: safe diagnostics + live non-message verification.
    const officialConfig = config as WhatsAppOfficialConfig;
    const adapter = createWhatsAppAdapterForConfig(config);
    const configSummary = adapter.getConfigSummary?.() ?? {
      provider: 'official' as const,
      phoneNumberId: officialConfig.phoneNumberId,
      apiVersion: officialConfig.apiVersion,
      apiBaseUrl: officialConfig.apiBaseUrl,
    };
    const verification = adapter.verifyConnection
      ? await adapter.verifyConnection()
      : { verified: false as const, reason: 'API_ERROR' as const, message: 'Verification is not supported by this provider.' };
    const status = verification.verified ? 'CONNECTED' : 'DISCONNECTED';
    res.json({ configured: true, provider: 'official', status, config: configSummary, verification });
  } catch (error) {
    next(error);
  }
};