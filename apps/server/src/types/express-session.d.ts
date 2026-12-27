import 'express-session';

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    passwordFingerprint?: string;
    createdAt?: number;
    lastActivityAt?: number;
  }
}
