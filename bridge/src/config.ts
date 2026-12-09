/**
 * config.ts - Configuration management for the WebSocket-to-TCP bridge.
 * Loads settings from environment variables and command line flags with safe defaults.
 */

import path from 'path';

export interface BridgeConfig {
  bridgeHost: string;
  bridgePort: number;
  tcpHost: string;
  tcpPort: number;
  maxPayloadSize: number;
  maxAttachmentBytes?: number;
  storageDir?: string;
  pingIntervalMs: number;
  tlsCertPath: string;
  tlsKeyPath: string;
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

export function loadConfig(): BridgeConfig {
  const bridgeHost =
    parseArg('--host') ||
    process.env.BRIDGE_HOST ||
    '0.0.0.0';

  const bridgePort = parseInt(
    parseArg('--port') ||
    process.env.BRIDGE_PORT ||
    process.env.PORT ||
    '8081',
    10
  );

  const tcpHost =
    parseArg('--tcp-host') ||
    process.env.TCP_HOST ||
    '127.0.0.1';

  const tcpPort = parseInt(
    parseArg('--tcp-port') ||
    process.env.TCP_PORT ||
    '8080',
    10
  );

  const maxPayloadSize = parseInt(
    process.env.MAX_PAYLOAD_SIZE || String(16 * 1024),
    10
  );

  const maxAttachmentBytes = parseInt(
    parseArg('--max-attachment-bytes') ||
    process.env.MAX_ATTACHMENT_BYTES ||
    String(25 * 1024 * 1024),
    10
  );

  const defaultStorageDir = path.resolve(process.cwd(), '..', 'storage', 'attachments');
  const storageDir = path.resolve(
    parseArg('--storage-dir') ||
    process.env.STORAGE_DIR ||
    defaultStorageDir
  );

  const pingIntervalMs = parseInt(
    process.env.PING_INTERVAL_MS || '30000',
    10
  );

  const tlsCertPath = parseArg('--tls-cert') || process.env.BRIDGE_TLS_CERT || '';
  const tlsKeyPath = parseArg('--tls-key') || process.env.BRIDGE_TLS_KEY || '';

  return {
    bridgeHost,
    bridgePort: isNaN(bridgePort) ? 8081 : bridgePort,
    tcpHost,
    tcpPort: isNaN(tcpPort) ? 8080 : tcpPort,
    maxPayloadSize: isNaN(maxPayloadSize) ? 16 * 1024 : maxPayloadSize,
    maxAttachmentBytes: isNaN(maxAttachmentBytes) || maxAttachmentBytes <= 0 ? 25 * 1024 * 1024 : maxAttachmentBytes,
    storageDir,
    pingIntervalMs: isNaN(pingIntervalMs) ? 30000 : pingIntervalMs,
    tlsCertPath,
    tlsKeyPath,
  };
}
