import type { ErrorRequestHandler, RequestHandler } from 'express';

export function createNotFoundHandler(): RequestHandler {
  return (req, res) => {
    res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.requestId },
    });
  };
}

export function createErrorHandler(): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    if (error instanceof SyntaxError && 'body' in (error as object)) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_JSON', message: 'Request body contains invalid JSON', requestId: req.requestId },
      });
      return;
    }

    if ((error as { type?: string } | undefined)?.type === 'entity.too.large') {
      res.status(413).json({
        success: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large', requestId: req.requestId },
      });
      return;
    }

    console.error('[UNHANDLED_ERROR]', JSON.stringify({
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      ip: req.ip,
      name: error instanceof Error ? error.name : 'NonError',
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }));

    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', requestId: req.requestId },
    });
  };
}