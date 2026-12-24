import { Request, Response, RequestHandler } from 'express';
import crypto from 'crypto';
import {
  normalizeWebhookEvents,
  processWebhookEvents,
  getWebhookConfigState,
  loadWhatsAppWebhookConfig,
} from '../services/whatsapp/whatsappWebhook.service';
import {
  normalizeOpenWAWebhookEvents,
  verifyOpenWAWebhookSignature,
  loadOpenWAWebhookConfig,
} from '../services/whatsapp';
import {
  getActiveRestoreId,
  isRestoreActive,
  spoolWebhookEventDuringRestore,
} from '../services/backup/restoreGuard.service';

/**
 * GET /api/webhooks/whatsapp
 * Meta webhook verification endpoint.
 * 
 * Meta sends a verification request with:
 * - hub.mode: 'subscribe'
 * - hub.verify_token: the configured verify token
 * - hub.challenge: a random string to echo back
 * 
 * Returns 200 with the challenge if verification succeeds, 403 otherwise.
 */
export const verifyWebhook: RequestHandler = async (req, res) => {
  const { configured, error } = getWebhookConfigState();

  if (!configured) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_NOT_CONFIGURED',
      errorMessage: 'WhatsApp webhook verification is not configured.',
    });
    return;
  }

  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode !== 'subscribe') {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_INVALID_MODE',
      errorMessage: 'Invalid hub.mode. Expected "subscribe".',
    });
    return;
  }

  const config = loadWhatsAppWebhookConfig();
  if (!config || token !== config.verifyToken) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_INVALID_TOKEN',
      errorMessage: 'Invalid verify token.',
    });
    return;
  }

  if (typeof challenge !== 'string') {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_MISSING_CHALLENGE',
      errorMessage: 'Missing hub.challenge parameter.',
    });
    return;
  }

  // Return the challenge as plain text (Meta expects this)
  res.set('Content-Type', 'text/plain');
  res.status(200).send(challenge);
};

/**
 * Verifies the X-Hub-Signature-256 header against the raw request body.
 * Returns true if valid, false otherwise.
 */
function verifySignature(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
  try {
    if (!signature || !signature.startsWith('sha256=')) {
      return false;
    }

    const expectedSignature = signature.slice(7); // Remove 'sha256=' prefix
    // A SHA-256 HMAC hex digest is exactly 64 hex characters. Reject any
    // malformed length/format BEFORE decoding/comparing: passing buffers
    // of unequal length to timingSafeEqual throws, and a forged malformed
    // signature must fail closed (403), never escape as an exception.
    if (!/^[0-9a-fA-F]{64}$/.test(expectedSignature)) {
      return false;
    }
    const expected = Buffer.from(expectedSignature, 'hex');

    const hmac = crypto.createHmac('sha256', appSecret);
    hmac.update(rawBody);
    const calculated = hmac.digest();

    if (expected.length !== calculated.length) {
      return false;
    }
    return crypto.timingSafeEqual(expected, calculated);
  } catch {
    return false;
  }
}

/**
 * POST /api/webhooks/whatsapp
 * Meta webhook delivery status endpoint.
 * 
 * Receives status updates for sent messages and updates the execution records.
 * Requires valid X-Hub-Signature-256 header when app secret is configured.
 */
export const receiveWebhook: RequestHandler = async (req, res) => {
  const { configured, error } = getWebhookConfigState();

  if (!configured) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_NOT_CONFIGURED',
      errorMessage: 'WhatsApp webhook is not configured.',
    });
    return;
  }

  const config = loadWhatsAppWebhookConfig();
  if (!config) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_NOT_CONFIGURED',
      errorMessage: 'WhatsApp webhook is not configured.',
    });
    return;
  }

  // Verify signature
  const signature = req.get('X-Hub-Signature-256');
  // Use raw body from express.raw() middleware (Buffer) or fallback to stringified parsed body
  const rawBody = req.body instanceof Buffer ? req.body : Buffer.from(JSON.stringify(req.body));

  if (!verifySignature(rawBody, signature, config.appSecret)) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_INVALID_SIGNATURE',
      errorMessage: 'Invalid webhook signature.',
    });
    return;
  }

  // Parse and normalize events. express.raw() leaves req.body as a Buffer, so
  // parse it (defensively) into a JSON object before normalizing.
  let parsedBody = req.body;
  if (Buffer.isBuffer(parsedBody)) {
    try {
      parsedBody = JSON.parse(parsedBody.toString('utf8'));
    } catch {
      parsedBody = null;
    }
  }
  const events = normalizeWebhookEvents(parsedBody);

  // Phase 4.4: while a restore owns the database, no event is settled into
  // the about-to-be-replaced file. Signature-verified events are spooled
  // durably (fsynced) and answered 503 so Meta retries and the spool replay
  // can apply them after the guard releases — even if spooling itself fails
  // for one event, the 503 keeps Meta's retry as the backstop.
  if (isRestoreActive()) {
    for (const event of events) {
      try {
        spoolWebhookEventDuringRestore('meta', event);
      } catch (error) {
        console.error('Failed to spool Meta webhook event during restore:', error instanceof Error ? error.message : error);
      }
    }
    res.status(503).json({
      success: false,
      errorCode: 'RESTORE_IN_PROGRESS',
      errorMessage: 'Database restore in progress; verified webhook event spooled for replay.',
      restoreId: getActiveRestoreId(),
    });
    return;
  }

  if (events.length === 0) {
    // No valid status events - still return 200 to acknowledge receipt
    res.json({ success: true, processed: 0 });
    return;
  }

  // Process events
  const results = await processWebhookEvents(events);

  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.filter((r) => !r.success).length;

  // Processing/storage failures return 503 so the provider retries the
  // delivery instead of the evidence being acknowledged and lost.
  if (failureCount > 0) {
    res.status(503).json({
      success: false,
      processed: events.length,
      succeeded: successCount,
      failed: failureCount,
    });
    return;
  }

  res.json({
    success: true,
    processed: events.length,
    succeeded: successCount,
    failed: failureCount,
  });
};

/**
 * POST /api/webhooks/whatsapp/openwa
 * OpenWA delivery-status webhook endpoint.
 *
 * OpenWA sends POST with:
 *   - X-OpenWA-Signature: sha256=<hex> (HMAC-SHA256 over the raw body using
 *     WHATSAPP_OPENWA_WEBHOOK_SECRET)
 *   - JSON body: { event, timestamp, sessionId, idempotencyKey, deliveryId, data: { id, status?, ... } }
 *
 * Supports three events: message.sent, message.ack, message.failed.
 * Authentication IS the HMAC signature and the endpoint fails closed: when
 * WHATSAPP_OPENWA_WEBHOOK_SECRET is not configured, no CMS session is required
 * but no event is processed either (503 WEBHOOK_NOT_CONFIGURED). No webhook is
 * ever registered with OpenWA automatically by this CMS.
 */
export const receiveOpenWAWebhook: RequestHandler = async (req, res) => {
  const openwaConfig = loadOpenWAWebhookConfig();

  // The OpenWA authorization model for this endpoint is the HMAC signature, and
  // it fails CLOSED. If no WHATSAPP_OPENWA_WEBHOOK_SECRET is configured the
  // endpoint cannot authenticate anything, so the event is rejected instead of
  // being processed. No secret value is ever logged or returned.
  if (!openwaConfig) {
    res.status(503).json({
      success: false,
      errorCode: 'WEBHOOK_NOT_CONFIGURED',
      errorMessage: 'OpenWA webhook is not configured. Set WHATSAPP_OPENWA_WEBHOOK_SECRET to enable signed delivery-status events.',
    });
    return;
  }

  // Verify the X-OpenWA-Signature header against the raw request body.
  const signature = req.get('X-OpenWA-Signature');
  // The raw-body middleware must be active. Never reconstruct a body from
  // parsed JSON: HMAC verification must cover the exact bytes received.
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({
      success: false,
      errorCode: 'WEBHOOK_RAW_BODY_REQUIRED',
      errorMessage: 'OpenWA webhook requires the exact raw request body.',
    });
    return;
  }
  const rawBody = req.body;

  if (!verifyOpenWAWebhookSignature(rawBody, signature, openwaConfig.secret)) {
    res.status(403).json({
      success: false,
      errorCode: 'WEBHOOK_INVALID_SIGNATURE',
      errorMessage: 'Invalid OpenWA webhook signature.',
    });
    return;
  }

  // Parse the body. express.raw() leaves req.body as a Buffer for
  // application/json when the raw middleware is active.
  let parsedBody: unknown = req.body;
  if (Buffer.isBuffer(parsedBody)) {
    try {
      parsedBody = JSON.parse(parsedBody.toString('utf8'));
    } catch {
      parsedBody = null;
    }
  }

  if (!parsedBody || typeof parsedBody !== 'object') {
    // Malformed — acknowledge safely, do not process.
    res.json({ success: true, processed: 0 });
    return;
  }

  const events = normalizeOpenWAWebhookEvents(parsedBody);

  // Phase 4.4: OpenWA's own retry window (~15-75s total, in-memory queue lost
  // on restart when durability is off) is far shorter than a restore drain +
  // swap, so a bare 503 would lose the event. Spool the signature-verified
  // event durably first, then still answer 503: replay after the guard
  // releases applies it idempotently against the restored database.
  if (isRestoreActive()) {
    for (const event of events) {
      try {
        spoolWebhookEventDuringRestore('openwa', event);
      } catch (error) {
        console.error('Failed to spool OpenWA webhook event during restore:', error instanceof Error ? error.message : error);
      }
    }
    res.status(503).json({
      success: false,
      errorCode: 'RESTORE_IN_PROGRESS',
      errorMessage: 'Database restore in progress; verified webhook event spooled for replay.',
      restoreId: getActiveRestoreId(),
    });
    return;
  }

  if (events.length === 0) {
    // No recognizable OpenWA delivery event — acknowledge safely.
    res.json({ success: true, processed: 0 });
    return;
  }

  const results = await processWebhookEvents(events);

  const successCount = results.filter((r) => r.success).length;
  const failureCount = results.filter((r) => !r.success).length;

  // Processing/storage failures return 503 so the provider retries the
  // delivery instead of the evidence being acknowledged and lost.
  if (failureCount > 0) {
    res.status(503).json({
      success: false,
      processed: events.length,
      succeeded: successCount,
      failed: failureCount,
    });
    return;
  }

  res.json({
    success: true,
    processed: events.length,
    succeeded: successCount,
    failed: failureCount,
  });
};
