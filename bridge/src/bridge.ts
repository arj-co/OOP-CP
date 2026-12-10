/**
 * bridge.ts - High-performance, transparent WebSocket-to-TCP bridge.
 * Maps every browser WebSocket connection 1:1 to an independent TCP client socket,
 * enforcing LF framing ('\n'), wire-size constraints, and clean session lifecycle.
 */

import https from 'https';
import type { IncomingMessage, ServerResponse } from 'http';
import fs from 'fs';
import net from 'net';
import path from 'path';
import crypto from 'crypto';
import { AccessToken } from 'livekit-server-sdk';
import { WebSocket, WebSocketServer, RawData } from 'ws';
import { BridgeConfig } from './config.js';
import { AuthSessionStore, type AuthenticatedIdentity } from './auth.js';
import {
  AttachmentService,
  type AttachmentAuthorizer,
  type AttachmentCategory,
  type AttachmentRecord,
  type ConversationScope,
  type DownloadAuthResult,
} from './attachments.js';
import { DirectoryError, E2eeDirectory } from './e2ee-directory.js';

interface ClientSession {
  id: string;
  ws: WebSocket;
  tcpSocket: net.Socket;
  tcpConnected: boolean;
  tcpBuffer: string;
  pendingTcpWrites: string[];
  remoteAddress: string;
  connectedAt: Date;
  identity?: { userId: number; username: string };
}

interface ActiveCall {
  id: string;
  callerSessionId: string;
  callerUsername: string;
  calleeSessionId: string;
  calleeUsername: string;
  mode: 'audio' | 'video';
  status: 'ringing' | 'connecting';
  ringTimer: NodeJS.Timeout;
}

export class ChatWebSocketBridge {
  private config: BridgeConfig;
  private httpServer: https.Server | null = null;
  private wss: WebSocketServer | null = null;
  private sessions: Map<string, ClientSession> = new Map();
  private sessionCounter: number = 0;
  private pingIntervalTimer: NodeJS.Timeout | null = null;
  private isShuttingDown: boolean = false;
  private authStore: AuthSessionStore;
  private attachmentService: AttachmentService;
  private e2eeDirectory: E2eeDirectory;
  private rpcCounter: number = 0;
  private pendingBridgeRpcs: Map<
    string,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  > = new Map();
  private activeCalls = new Map<string, ActiveCall>();
  private callIdBySession = new Map<string, string>();
  private callIdByUser = new Map<string, string>();

  constructor(config: BridgeConfig) {
    this.config = config;
    this.authStore = new AuthSessionStore();
    const authorizer: AttachmentAuthorizer = {
      registerAttachment: (record, identity) => this.rpcRegisterAttachment(record, identity),
      authorizeAndGetAttachment: (attachmentId, identity) => this.rpcGetAttachment(attachmentId, identity),
    };
    const resolvedStorageDir =
      config.storageDir || path.resolve(process.cwd(), '..', 'storage', 'attachments');
    const resolvedMaxBytes =
      typeof config.maxAttachmentBytes === 'number' && config.maxAttachmentBytes > 0
        ? config.maxAttachmentBytes
        : 25 * 1024 * 1024;
    this.attachmentService = new AttachmentService(
      resolvedStorageDir,
      resolvedMaxBytes,
      authorizer
    );
    this.e2eeDirectory = new E2eeDirectory(path.join(path.dirname(resolvedStorageDir), 'e2ee'));
  }

  public getE2eeDirectory(): E2eeDirectory {
    return this.e2eeDirectory;
  }

  public getAttachmentService(): AttachmentService {
    return this.attachmentService;
  }

  public getAuthStore(): AuthSessionStore {
    return this.authStore;
  }

  /**
   * Starts the HTTPS and secure WebSocket bridge server.
   */
  public async start(): Promise<void> {
    if (!this.config.tlsCertPath || !this.config.tlsKeyPath) {
      throw new Error('WSS is required. Set BRIDGE_TLS_CERT and BRIDGE_TLS_KEY to a trusted certificate and private key.');
    }
    if (this.config.tcpHost !== '127.0.0.1') {
      throw new Error('The C++ backend must use TCP_HOST=127.0.0.1 so credentials stay on the local machine.');
    }
    return new Promise((resolve, reject) => {
      // TLS terminates here. The C++ backend is bound to loopback, so the
      // bridge-to-server TCP hop never crosses the LAN.
      this.httpServer = https.createServer({
        cert: fs.readFileSync(this.config.tlsCertPath),
        key: fs.readFileSync(this.config.tlsKeyPath),
        minVersion: 'TLSv1.2',
      }, (req, res) => {
        void this.handleHttpRequest(req, res).catch((err: unknown) => {
          console.error('[Bridge] HTTP request failed:', err instanceof Error ? err.message : 'Unknown error');
          if (res.headersSent || res.destroyed) {
            res.destroy();
            return;
          }
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(JSON.stringify({ error: 'Internal server error', code: 'ERR_INTERNAL' }));
        });
      });

      this.wss = new WebSocketServer({
        server: this.httpServer,
        maxPayload: this.config.maxPayloadSize * 2, // Allow reasonable envelope overhead before rejection
      });

      this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
        this.handleNewWebSocketConnection(ws, req);
      });

      this.wss.on('error', (err: Error) => {
        console.error('[Bridge] WebSocket server error:', err.message);
      });

      // Start ping heartbeat timer
      if (this.config.pingIntervalMs > 0) {
        this.pingIntervalTimer = setInterval(() => {
          this.checkHeartbeats();
        }, this.config.pingIntervalMs);
      }

      this.httpServer.on('error', (err: Error) => {
        reject(err);
      });

      this.httpServer.listen(this.config.bridgePort, this.config.bridgeHost, () => {
        console.log(
          `[Bridge] Secure WebSocket bridge listening on wss://${this.config.bridgeHost}:${this.config.bridgePort}`
        );
        console.log(
          `[Bridge] Forwarding 1:1 sessions to TCP server at ${this.config.tcpHost}:${this.config.tcpPort}`
        );
        resolve();
      });
    });
  }

  /**
   * Gracefully shuts down the bridge server and terminates all active TCP and WS connections.
   */
  public async stop(): Promise<void> {
    this.isShuttingDown = true;

    if (this.pingIntervalTimer) {
      clearInterval(this.pingIntervalTimer);
      this.pingIntervalTimer = null;
    }

    // Close all active sessions
    for (const session of this.sessions.values()) {
      this.destroySession(session, 'Bridge shutting down');
    }
    this.sessions.clear();

    return new Promise((resolve) => {
      if (this.wss) {
        this.wss.close(() => {
          if (this.httpServer) {
            this.httpServer.close(() => resolve());
          } else {
            resolve();
          }
        });
      } else if (this.httpServer) {
        this.httpServer.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  public getActiveSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Handles a new incoming browser WebSocket connection by spawning a dedicated TCP socket.
   */
  private handleNewWebSocketConnection(ws: WebSocket, req: IncomingMessage): void {
    if (this.isShuttingDown) {
      ws.close(1001, 'Bridge is shutting down');
      return;
    }

    const sessionId = `ws-session-${++this.sessionCounter}`;
    const remoteAddr = req.socket.remoteAddress || 'unknown';

    // Establish a dedicated TCP socket connection to the C++ server
    const tcpSocket = new net.Socket();
    tcpSocket.setNoDelay(true);

    const session: ClientSession = {
      id: sessionId,
      ws,
      tcpSocket,
      tcpConnected: false,
      tcpBuffer: '',
      pendingTcpWrites: [],
      remoteAddress: remoteAddr,
      connectedAt: new Date(),
    };

    this.sessions.set(sessionId, session);
    console.log(`[Bridge] [${sessionId}] New connection from ${remoteAddr}. Connecting to TCP ${this.config.tcpHost}:${this.config.tcpPort}...`);

    // Connect to TCP server
    tcpSocket.connect(this.config.tcpPort, this.config.tcpHost, () => {
      session.tcpConnected = true;
      console.log(`[Bridge] [${sessionId}] Connected to TCP chat server.`);

      // Flush any queued writes that arrived before TCP connect completed
      while (session.pendingTcpWrites.length > 0) {
        const payload = session.pendingTcpWrites.shift();
        if (payload) {
          tcpSocket.write(payload);
        }
      }
    });

    // Handle incoming data from the C++ TCP Server
    tcpSocket.on('data', (chunk: Buffer) => {
      session.tcpBuffer += chunk.toString('utf-8');

      // Extract all complete newline-delimited frames
      let newlineIdx: number;
      while ((newlineIdx = session.tcpBuffer.indexOf('\n')) !== -1) {
        let line = session.tcpBuffer.slice(0, newlineIdx);
        session.tcpBuffer = session.tcpBuffer.slice(newlineIdx + 1);

        // Strip trailing carriage return if present
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line.length === 0) {
          continue;
        }

        // Forward to the browser WebSocket client (unless this is an internal bridge RPC response)
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.id === 'string' && parsed.id.startsWith('__bridge_rpc_')) {
            const pending = this.pendingBridgeRpcs.get(parsed.id);
            if (pending) {
              this.pendingBridgeRpcs.delete(parsed.id);
              clearTimeout(pending.timer);
              pending.resolve(parsed);
            }
            continue;
          }
          if (ws.readyState === WebSocket.OPEN) {
            let outbound = line;
            if (
              parsed.version === 1 &&
              (parsed.type === 'login_ack' || parsed.type === 'account_register_ack') &&
              parsed.status === 'ok' &&
              typeof parsed.user_id === 'number' &&
              parsed.user_id > 0 &&
              typeof parsed.username === 'string' &&
              parsed.username.length > 0
            ) {
              session.identity = { userId: parsed.user_id, username: parsed.username };
              const token = this.authStore.issueToken(parsed.user_id, parsed.username, session.id);
              parsed.auth_token = token;
              outbound = JSON.stringify(parsed);
            }
            ws.send(outbound);
          }
        } catch {
          // Non-JSON or legacy v0 frame; forward as-is
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(line);
          }
        }
      }
    });

    // Handle TCP connection closure by server
    tcpSocket.on('close', (hadError: boolean) => {
      console.log(`[Bridge] [${sessionId}] TCP connection closed (hadError: ${hadError}).`);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'TCP backend closed connection');
      }
      this.sessions.delete(sessionId);
    });

    // Handle TCP socket errors
    tcpSocket.on('error', (err: Error) => {
      console.error(`[Bridge] [${sessionId}] TCP socket error:`, err.message);
      if (ws.readyState === WebSocket.OPEN) {
        // Send a structured error before closing if possible
        const errPayload = JSON.stringify({
          version: 1,
          type: 'error',
          code: 'ERR_BACKEND_UNAVAILABLE',
          detail: `TCP chat server connection error: ${err.message}`,
          status: 'error',
        });
        ws.send(errPayload);
      }
      this.destroySession(session, 'TCP error');
    });

    // Handle incoming messages from the Browser WebSocket client
    ws.on('message', (data: RawData) => {
      let messageStr: string;
      if (typeof data === 'string') {
        messageStr = data;
      } else if (Buffer.isBuffer(data)) {
        messageStr = data.toString('utf-8');
      } else if (Array.isArray(data)) {
        messageStr = Buffer.concat(data).toString('utf-8');
      } else {
        messageStr = Buffer.from(data).toString('utf-8');
      }

      // Trim outer whitespace
      messageStr = messageStr.trim();
      if (!messageStr) {
        return;
      }

      // The C++ backend sees the bridge's loopback socket as the peer. Inject
      // the bridge-observed address on authentication requests so throttling
      // applies to the actual browser device. Overwrite any client-supplied value.
      try {
        const parsed = JSON.parse(messageStr) as Record<string, unknown>;
        if (parsed.version === 1 &&
            (parsed.type === 'msg_direct_req' || parsed.type === 'room_msg_req')) {
          const content = typeof parsed.content === 'string' ? parsed.content : '';
          if (!content.startsWith('MLS1:') && !content.startsWith('MLSCTL1:')) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                version: 1,
                type: 'error',
                id: typeof parsed.id === 'string' ? parsed.id : undefined,
                code: 'ERR_E2EE_REQUIRED',
                detail: 'Direct and room messages must use an MLS encrypted envelope.',
                status: 'error',
              }));
            }
            return;
          }
        }
        if (parsed.version === 1 &&
            (parsed.type === 'account_register_req' || parsed.type === 'login_req')) {
          parsed.client_ip = session.remoteAddress;
          messageStr = JSON.stringify(parsed);
        }
      } catch {
        // Leave malformed input unchanged for the C++ protocol parser to reject.
      }

      // Enforce the configured wire limit, including the trailing newline.
      const wireSize = Buffer.byteLength(messageStr, 'utf-8') + 1; // +1 for '\n'
      if (wireSize > this.config.maxPayloadSize) {
        console.warn(
          `[Bridge] [${sessionId}] Rejected oversized message from browser (${wireSize} > ${this.config.maxPayloadSize} bytes).`
        );
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              version: 1,
              type: 'error',
              code: 'ERR_MESSAGE_TOO_LARGE',
              detail: `Message wire size (${wireSize} bytes) exceeds limit of ${this.config.maxPayloadSize} bytes`,
              status: 'error',
            })
          );
        }
        return;
      }

      // Call setup is ephemeral and browser-only. Keep it on the authenticated
      // WSS sessions so SDP/ICE frames never enter chat persistence or logs.
      if (this.handleCallMessage(session, messageStr)) {
        return;
      }

      // Format with newline delimiter for wire framing
      const framedData = messageStr + '\n';

      if (session.tcpConnected) {
        tcpSocket.write(framedData);
      } else {
        // Buffer until TCP connects
        session.pendingTcpWrites.push(framedData);
      }
    });

    // Handle WebSocket close from browser
    ws.on('close', (code: number, reason: Buffer) => {
      console.log(
        `[Bridge] [${sessionId}] Browser WebSocket closed (${code}: ${reason.toString() || 'normal'}).`
      );
      this.destroySession(session, 'WebSocket closed');
    });

    // Handle WebSocket errors
    ws.on('error', (err: Error) => {
      console.error(`[Bridge] [${sessionId}] Browser WebSocket error:`, err.message);
      this.destroySession(session, 'WebSocket error');
    });
  }

  /**
   * Cleanly closes both ends of a session and removes it from the registry.
   */
  private destroySession(session: ClientSession, reason: string): void {
    this.endCallsForSession(session.id);
    this.sessions.delete(session.id);
    this.authStore.revokeByWsSession(session.id);

    try {
      if (!session.tcpSocket.destroyed) {
        session.tcpSocket.destroy();
      }
    } catch {
      // Ignore already closed socket
    }

    try {
      if (
        session.ws.readyState === WebSocket.OPEN ||
        session.ws.readyState === WebSocket.CONNECTING
      ) {
        session.ws.close(1000, reason);
      }
    } catch {
      // Ignore already closed WS
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, X-Attachment-Id');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/api/calls/ice-config') {
      const identity = this.authStore.verifyBearerHeader(req.headers.authorization);
      if (!identity) {
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify({ error: 'Authentication required', code: 'ERR_UNAUTHORIZED' }));
        return;
      }

      const iceServers: Record<string, unknown>[] = [];
      if (this.config.stunUrls.length > 0) {
        iceServers.push({ urls: this.config.stunUrls });
      }
      if (this.config.turnUrls.length > 0 && this.config.turnSharedSecret) {
        const expiresAt = Math.floor(Date.now() / 1000) + this.config.turnCredentialTtlSeconds;
        const username = `${expiresAt}:${identity.userId}`;
        const credential = crypto
          .createHmac('sha1', this.config.turnSharedSecret)
          .update(username)
          .digest('base64');
        iceServers.push({ urls: this.config.turnUrls, username, credential });
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({ iceServers }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rooms/meeting-token') {
      const identity = this.authStore.verifyBearerHeader(req.headers.authorization);
      if (!identity) {
        this.sendJson(res, 401, { error: 'Authentication required', code: 'ERR_UNAUTHORIZED' });
        req.resume();
        return;
      }

      if (!this.config.livekitUrl || !this.config.livekitApiKey || !this.config.livekitApiSecret) {
        this.sendJson(res, 503, {
          error: 'Group meetings are not configured. Set LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET on the bridge.',
          code: 'ERR_LIVEKIT_NOT_CONFIGURED',
        });
        req.resume();
        return;
      }
      let livekitServerUrl: URL;
      try {
        livekitServerUrl = new URL(this.config.livekitUrl);
      } catch {
        this.sendJson(res, 503, {
          error: 'LIVEKIT_URL must be a valid secure WebSocket URL (wss://...).',
          code: 'ERR_LIVEKIT_CONFIGURATION',
        });
        req.resume();
        return;
      }
      if (livekitServerUrl.protocol !== 'wss:' || !livekitServerUrl.hostname) {
        this.sendJson(res, 503, {
          error: 'LIVEKIT_URL must be a secure WebSocket URL (wss://...).',
          code: 'ERR_LIVEKIT_CONFIGURATION',
        });
        req.resume();
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await this.readJsonBody(req, 4096);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid request body';
        this.sendJson(res, 400, { error: message, code: 'ERR_INVALID_REQUEST' });
        return;
      }

      const requestedRoom = typeof body.room === 'string' ? body.room.trim() : '';
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(requestedRoom)) {
        this.sendJson(res, 400, { error: 'Provide a valid room name.', code: 'ERR_INVALID_ROOM' });
        return;
      }

      let membership: Record<string, unknown>;
      try {
        membership = await this.sendBridgeRpc(identity.wsSessionId, {
          type: 'room_members_req',
          room: requestedRoom,
          page: 1,
          limit: 1,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not verify room membership';
        this.sendJson(res, 503, { error: message, code: 'ERR_ROOM_CHECK_UNAVAILABLE' });
        return;
      }

      if (membership.type === 'error' || membership.status !== 'ok') {
        const code = typeof membership.code === 'string' ? membership.code : 'ERR_ROOM_ACCESS';
        const status = code === 'ERR_NOT_IN_ROOM' ? 403 : code === 'ERR_ROOM_NOT_FOUND' ? 404 : 400;
        this.sendJson(res, status, {
          error: typeof membership.detail === 'string' ? membership.detail : 'You must be a current member of this room.',
          code,
        });
        return;
      }

      const roomInstanceId = membership.room_instance_id;
      const canonicalRoom = membership.room;
      if (!Number.isSafeInteger(roomInstanceId) || typeof roomInstanceId !== 'number' || roomInstanceId <= 0 || typeof canonicalRoom !== 'string') {
        this.sendJson(res, 502, { error: 'The chat server did not return a valid room identity.', code: 'ERR_INVALID_ROOM_IDENTITY' });
        return;
      }

      const mediaRoom = `chatroom-${roomInstanceId}`;
      const accessToken = new AccessToken(this.config.livekitApiKey, this.config.livekitApiSecret, {
        identity: `account-${identity.userId}-${crypto.randomBytes(8).toString('hex')}`,
        name: identity.username,
        ttl: '5m',
      });
      accessToken.addGrant({
        roomJoin: true,
        room: mediaRoom,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      });

      const token = await accessToken.toJwt();
      this.sendJson(res, 200, {
        serverUrl: livekitServerUrl.toString().replace(/\/$/, ''),
        token,
        room: canonicalRoom,
        participantName: identity.username,
      });
      return;
    }

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          activeSessions: this.sessions.size,
          tcpTarget: `${this.config.tcpHost}:${this.config.tcpPort}`,
          maxAttachmentBytes:
            typeof this.config.maxAttachmentBytes === 'number' && this.config.maxAttachmentBytes > 0
              ? this.config.maxAttachmentBytes
              : 25 * 1024 * 1024,
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    if (req.method === 'POST' && pathname === '/api/attachments') {
      const identity = this.authStore.verifyBearerHeader(req.headers.authorization);
      if (!identity) {
        req.resume();
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Authentication required', code: 'ERR_UNAUTHORIZED' }));
        return;
      }
      await this.attachmentService.handleUpload(req, res, identity);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/attachments/')) {
      const identity = this.authStore.verifyBearerHeader(req.headers.authorization);
      if (!identity) {
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Authentication required', code: 'ERR_UNAUTHORIZED' }));
        return;
      }
      // Attachment IDs are restricted to ASCII hex and hyphens by handleDownload.
      // Keep the raw path segment so malformed percent-encoding cannot throw here.
      const attachmentId = pathname.slice('/api/attachments/'.length);
      const forceDownload = parsedUrl.searchParams.get('download') === '1';
      await this.attachmentService.handleDownload(req, res, identity, attachmentId, forceDownload);
      return;
    }

    if (pathname.startsWith('/api/e2ee/')) {
      await this.handleE2eeRequest(req, res, pathname);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }

  /** Pushes a small "something changed" hint to browsers; it carries no secret. */
  private notifyE2ee(event: 'mailbox' | 'devices', account: string, onlyAccount: boolean): void {
    const frame = JSON.stringify({ version: 1, type: 'e2ee_notify', event, account });
    for (const session of this.sessions.values()) {
      if (!session.identity || session.ws.readyState !== WebSocket.OPEN) continue;
      if (onlyAccount && session.identity.username.toLowerCase() !== account.toLowerCase()) continue;
      session.ws.send(frame);
    }
  }

  /**
   * Public-key directory, device mailbox, and encrypted backups for browser E2EE.
   * Everything stored here is public or ciphertext; see e2ee-directory.ts.
   */
  private async handleE2eeRequest(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const identity = this.authStore.verifyBearerHeader(req.headers.authorization);
    if (!identity) {
      req.resume();
      this.sendJson(res, 401, { error: 'Authentication required', code: 'ERR_UNAUTHORIZED' });
      return;
    }
    const directory = this.e2eeDirectory;
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    try {
      if (req.method === 'GET' && pathname.startsWith('/api/e2ee/devices/')) {
        const account = decodeURIComponent(pathname.slice('/api/e2ee/devices/'.length));
        if (!account || account.length > 64) throw new DirectoryError(400, 'ERR_E2EE_ACCOUNT', 'Invalid account name');
        this.sendJson(res, 200, { signed: directory.getManifest(account) });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/e2ee/backup') {
        this.sendJson(res, 200, { backups: directory.getBackups(identity.username) });
        return;
      }
      if (req.method !== 'POST') {
        this.sendJson(res, 404, { error: 'Not found', code: 'ERR_NOT_FOUND' });
        return;
      }
      const body = await this.readJsonBody(req, 9 * 1024 * 1024);
      switch (pathname) {
        case '/api/e2ee/devices': {
          const manifest = directory.putManifest(
            identity.username,
            { manifest: text(body.manifest), signature: text(body.signature) },
            body.reset === true,
          );
          this.notifyE2ee('devices', identity.username, false);
          this.sendJson(res, 200, { version: manifest.version });
          return;
        }
        case '/api/e2ee/keypackages': {
          const packages = Array.isArray(body.packages) ? (body.packages as string[]) : [];
          const fallback = typeof body.fallback === 'string' ? body.fallback : undefined;
          this.sendJson(res, 200, { available: directory.putKeyPackages(identity.username, text(body.device_id), packages, fallback) });
          return;
        }
        case '/api/e2ee/keypackages/claim': {
          this.sendJson(res, 200, { packages: directory.claimKeyPackages(text(body.account), identity.username) });
          return;
        }
        case '/api/e2ee/mailbox': {
          const toAccount = text(body.to_account);
          directory.postMailbox(toAccount, text(body.to_device), identity.username, text(body.payload));
          this.notifyE2ee('mailbox', toAccount, true);
          this.sendJson(res, 200, { status: 'ok' });
          return;
        }
        case '/api/e2ee/mailbox/drain': {
          this.sendJson(res, 200, { items: directory.drainMailbox(identity.username, text(body.device_id)) });
          return;
        }
        case '/api/e2ee/backup': {
          directory.putBackup(identity.username, text(body.device_id), text(body.blob));
          this.sendJson(res, 200, { status: 'ok' });
          return;
        }
        default:
          this.sendJson(res, 404, { error: 'Not found', code: 'ERR_NOT_FOUND' });
      }
    } catch (error) {
      if (error instanceof DirectoryError) {
        this.sendJson(res, error.status, { error: error.message, code: error.code });
      } else {
        this.sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid request', code: 'ERR_E2EE_REQUEST' });
      }
    }
  }

  private sendBridgeRpc(wsSessionId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.sessions.get(wsSessionId);
    if (!session || !session.tcpConnected || session.tcpSocket.destroyed) {
      return Promise.reject(new Error('Authenticated TCP session is not connected'));
    }

    const rpcId = `__bridge_rpc_${++this.rpcCounter}`;
    const frame = JSON.stringify({ ...payload, version: 1, id: rpcId }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBridgeRpcs.delete(rpcId);
        reject(new Error('Bridge-to-server RPC timed out'));
      }, 5000);

      this.pendingBridgeRpcs.set(rpcId, { resolve, reject, timer });
      session.tcpSocket.write(frame);
    });
  }

  private sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(body));
  }

  private async readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        req.resume();
        throw new Error('Request body is too large');
      }
      chunks.push(buffer);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Request body must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  }

  private async rpcRegisterAttachment(record: AttachmentRecord, identity: AuthenticatedIdentity): Promise<void> {
    const resp = await this.sendBridgeRpc(identity.wsSessionId, {
      type: 'attachment_register_req',
      attachment: {
        attachment_id: record.attachmentId,
        filename: record.originalFilename,
        mime_type: record.mimeType,
        category: record.category,
        size_bytes: record.sizeBytes,
        storage_path: record.storageRelPath,
        sha256: record.sha256,
        created_at: record.createdAt,
        conversation_type: record.conversationType,
        ...(record.targetUser ? { target_user: record.targetUser } : {}),
        ...(record.roomName ? { room_name: record.roomName } : {}),
      },
    });
    if (resp.status !== 'ok') {
      throw new Error(typeof resp.detail === 'string' ? resp.detail : 'Failed to register attachment in SQLite');
    }
  }

  private async rpcGetAttachment(
    attachmentId: string,
    identity: AuthenticatedIdentity
  ): Promise<DownloadAuthResult> {
    const resp = await this.sendBridgeRpc(identity.wsSessionId, {
      type: 'attachment_get_req',
      attachment: {
        attachment_id: attachmentId,
      },
    });

    if (resp.type === 'error') {
      if (resp.code === 'ERR_UNAUTHORIZED') {
        return { status: 'forbidden' };
      }
      return { status: 'not_found' };
    }

    const att = resp.attachment as Record<string, unknown> | undefined;
    if (!att || typeof att.attachment_id !== 'string' || typeof att.storage_path !== 'string') {
      return { status: 'not_found' };
    }

    const record: AttachmentRecord = {
      attachmentId: att.attachment_id,
      uploaderUserId: 0,
      uploaderUsername: typeof att.uploader === 'string' ? att.uploader : '',
      originalFilename: typeof att.filename === 'string' ? att.filename : 'attachment',
      mimeType: typeof att.mime_type === 'string' ? att.mime_type : 'application/octet-stream',
      category: (typeof att.category === 'string' ? att.category : 'other') as AttachmentCategory,
      sizeBytes: typeof att.size_bytes === 'number' ? att.size_bytes : 0,
      storageRelPath: att.storage_path,
      sha256: typeof att.sha256 === 'string' ? att.sha256 : '',
      createdAt: typeof att.created_at === 'number' ? att.created_at : 0,
      conversationType: (typeof att.conversation_type === 'string' ? att.conversation_type : 'public') as ConversationScope,
      targetUser: typeof att.target_user === 'string' ? att.target_user : undefined,
      roomName: typeof att.room_name === 'string' ? att.room_name : undefined,
      msgId: typeof att.msg_id === 'string' ? att.msg_id : undefined,
    };

    return { status: 'ok', record };
  }

  private sendCallFrame(sessionId: string, frame: Record<string, unknown>): void {
    const session = this.sessions.get(sessionId);
    if (session?.identity && session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ version: 1, ...frame }));
    }
  }

  private failCall(session: ClientSession, code: string, detail: string): void {
    this.sendCallFrame(session.id, { type: 'call_failed', code, detail });
  }

  private handleCallMessage(session: ClientSession, messageStr: string): boolean {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(messageStr) as Record<string, unknown>;
    } catch {
      return false;
    }

    const type = frame.type;
    if (!['call_start', 'call_accept', 'call_reject', 'call_cancel', 'call_end', 'call_signal'].includes(String(type))) {
      return false;
    }

    const identity = session.identity;
    if (!identity || frame.version !== 1) {
      this.failCall(session, 'ERR_CALL_UNAUTHORIZED', 'Sign in before starting or joining a call.');
      return true;
    }

    if (type === 'call_start') {
      const to = typeof frame.to === 'string' ? frame.to.trim() : '';
      const mode = frame.mode;
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(to) || (mode !== 'audio' && mode !== 'video')) {
        this.failCall(session, 'ERR_CALL_INVALID_REQUEST', 'Choose a valid online user and call type.');
        return true;
      }
      if (to.toLowerCase() === identity.username.toLowerCase()) {
        this.failCall(session, 'ERR_CALL_SELF', 'You cannot call yourself.');
        return true;
      }
      if (this.callIdByUser.has(identity.username.toLowerCase())) {
        this.failCall(session, 'ERR_CALL_BUSY', 'You are already in a call.');
        return true;
      }
      const callee = [...this.sessions.values()].find(
        (candidate) => candidate.identity?.username.toLowerCase() === to.toLowerCase() &&
          candidate.ws.readyState === WebSocket.OPEN
      );
      if (!callee?.identity) {
        this.failCall(session, 'ERR_CALL_OFFLINE', `${to} is not online.`);
        return true;
      }
      if (this.callIdByUser.has(callee.identity.username.toLowerCase())) {
        this.failCall(session, 'ERR_CALL_BUSY', `${callee.identity.username} is already in a call.`);
        return true;
      }

      const callId = crypto.randomUUID();
      const call: ActiveCall = {
        id: callId,
        callerSessionId: session.id,
        callerUsername: identity.username,
        calleeSessionId: callee.id,
        calleeUsername: callee.identity.username,
        mode,
        status: 'ringing',
        ringTimer: setTimeout(() => this.finishCall(callId, 'call_timeout', 'The call was not answered.'), 30000),
      };
      this.activeCalls.set(callId, call);
      this.callIdBySession.set(session.id, callId);
      this.callIdBySession.set(callee.id, callId);
      this.callIdByUser.set(identity.username.toLowerCase(), callId);
      this.callIdByUser.set(callee.identity.username.toLowerCase(), callId);
      this.sendCallFrame(session.id, { type: 'call_outgoing', call_id: callId, peer: callee.identity.username, mode, status: 'ringing' });
      this.sendCallFrame(callee.id, { type: 'call_incoming', call_id: callId, from: identity.username, mode });
      return true;
    }

    const callId = typeof frame.call_id === 'string' ? frame.call_id : '';
    const call = this.activeCalls.get(callId);
    if (!call || (call.callerSessionId !== session.id && call.calleeSessionId !== session.id)) {
      this.failCall(session, 'ERR_CALL_NOT_FOUND', 'This call is no longer available.');
      return true;
    }

    const isCaller = call.callerSessionId === session.id;
    const peerSessionId = isCaller ? call.calleeSessionId : call.callerSessionId;
    if (type === 'call_accept' || type === 'call_reject') {
      if (isCaller || call.status !== 'ringing') {
        this.failCall(session, 'ERR_CALL_INVALID_STATE', 'This call can no longer be answered.');
        return true;
      }
      if (type === 'call_reject') {
        this.finishCall(callId, 'call_rejected', 'The call was declined.');
        return true;
      }
      clearTimeout(call.ringTimer);
      call.status = 'connecting';
      this.sendCallFrame(call.callerSessionId, { type: 'call_accepted', call_id: callId, peer: call.calleeUsername, mode: call.mode, role: 'caller' });
      this.sendCallFrame(call.calleeSessionId, { type: 'call_accepted', call_id: callId, peer: call.callerUsername, mode: call.mode, role: 'callee' });
      return true;
    }

    if (type === 'call_cancel') {
      if (!isCaller || call.status !== 'ringing') {
        this.failCall(session, 'ERR_CALL_INVALID_STATE', 'Only the caller can cancel a ringing call.');
        return true;
      }
      this.finishCall(callId, 'call_cancelled', 'The caller cancelled the call.');
      return true;
    }

    if (type === 'call_end') {
      this.finishCall(callId, 'call_ended', `${identity.username} ended the call.`);
      return true;
    }

    if (type === 'call_signal') {
      if (call.status !== 'connecting') {
        this.failCall(session, 'ERR_CALL_INVALID_STATE', 'Signaling is only allowed after the call is accepted.');
        return true;
      }
      const signalType = frame.signal_type;
      const outbound: Record<string, unknown> = {
        type: 'call_signal',
        call_id: callId,
        signal_id: crypto.randomUUID(),
        from: identity.username,
      };
      // Offers, answers and ICE candidates are sealed by the browsers with the
      // verified MLS conversation key, so the bridge cannot read or alter the
      // DTLS fingerprints that authenticate the media connection.
      const sealed = frame.sealed;
      if (signalType !== 'sealed' || typeof sealed !== 'string' || !sealed.startsWith('MLS1:') || sealed.length > 24000) {
        this.failCall(session, 'ERR_CALL_INVALID_SIGNAL', 'Call signaling must be sealed with the verified conversation key.');
        return true;
      }
      outbound.signal_type = 'sealed';
      outbound.sealed = sealed;
      this.sendCallFrame(peerSessionId, outbound);
      return true;
    }

    return true;
  }

  private finishCall(callId: string, event: string, detail: string): void {
    const call = this.activeCalls.get(callId);
    if (!call) return;
    clearTimeout(call.ringTimer);
    this.activeCalls.delete(callId);
    this.callIdBySession.delete(call.callerSessionId);
    this.callIdBySession.delete(call.calleeSessionId);
    this.callIdByUser.delete(call.callerUsername.toLowerCase());
    this.callIdByUser.delete(call.calleeUsername.toLowerCase());
    this.sendCallFrame(call.callerSessionId, { type: event, call_id: callId, detail });
    this.sendCallFrame(call.calleeSessionId, { type: event, call_id: callId, detail });
  }

  private endCallsForSession(sessionId: string): void {
    const callId = this.callIdBySession.get(sessionId);
    if (callId) {
      this.finishCall(callId, 'call_ended', 'The other participant disconnected.');
    }
  }

  /**
   * Pings all active WebSockets to keep connections alive and prune dead sockets.
   */
  private checkHeartbeats(): void {
    for (const session of this.sessions.values()) {
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.ping();
      }
    }
  }
}
