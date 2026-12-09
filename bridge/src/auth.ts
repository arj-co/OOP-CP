/**
 * auth.ts - Authenticated session token store for HTTP attachment endpoints.
 * Tokens are issued ONLY after the C++ backend verifies credentials and returns
 * a valid user_id and username on login_ack or account_register_ack.
 */

import crypto from 'crypto';

export interface AuthenticatedIdentity {
  userId: number;
  username: string;
  wsSessionId: string;
  issuedAt: number;
  expiresAt: number;
}

const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export class AuthSessionStore {
  private sessionsByTokenHash = new Map<string, AuthenticatedIdentity>();
  private tokenHashByWsSession = new Map<string, string>();
  private tokenTtlMs: number;

  constructor(tokenTtlMs: number = DEFAULT_TOKEN_TTL_MS) {
    this.tokenTtlMs = tokenTtlMs;
  }

  /**
   * Issues a cryptographically random opaque bearer token bound to a server-verified userId & username.
   */
  public issueToken(userId: number, username: string, wsSessionId: string): string {
    if (!Number.isInteger(userId) || userId <= 0 || !username) {
      throw new Error('Cannot issue token for unauthenticated identity');
    }

    // Revoke any previous token for the same WebSocket session
    this.revokeByWsSession(wsSessionId);

    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(rawToken);
    const now = Date.now();

    this.sessionsByTokenHash.set(tokenHash, {
      userId,
      username,
      wsSessionId,
      issuedAt: now,
      expiresAt: now + this.tokenTtlMs,
    });
    this.tokenHashByWsSession.set(wsSessionId, tokenHash);

    return rawToken;
  }

  /**
   * Verifies an HTTP `Authorization: Bearer <token>` header.
   * Never trusts client-supplied username headers or query parameters.
   */
  public verifyBearerHeader(authHeader: string | undefined): AuthenticatedIdentity | null {
    if (!authHeader || typeof authHeader !== 'string') {
      return null;
    }
    const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_-]{20,128})$/);
    if (!match) {
      return null;
    }

    const tokenHash = hashToken(match[1]);
    const identity = this.sessionsByTokenHash.get(tokenHash);
    if (!identity) {
      return null;
    }

    if (Date.now() > identity.expiresAt) {
      this.sessionsByTokenHash.delete(tokenHash);
      if (this.tokenHashByWsSession.get(identity.wsSessionId) === tokenHash) {
        this.tokenHashByWsSession.delete(identity.wsSessionId);
      }
      return null;
    }

    return identity;
  }

  /**
   * Revokes any token associated with a closed WebSocket session.
   */
  public revokeByWsSession(wsSessionId: string): void {
    const existingHash = this.tokenHashByWsSession.get(wsSessionId);
    if (existingHash) {
      this.sessionsByTokenHash.delete(existingHash);
      this.tokenHashByWsSession.delete(wsSessionId);
    }
  }

  public clear(): void {
    this.sessionsByTokenHash.clear();
    this.tokenHashByWsSession.clear();
  }
}
