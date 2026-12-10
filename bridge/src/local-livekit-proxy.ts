/**
 * Local-only TLS WebSocket proxy for a self-hosted LiveKit demo.
 *
 * LiveKit's local development server speaks plain ws:// on loopback. Browsers
 * loading this app over HTTPS require secure WebSockets, so this tiny proxy
 * terminates TLS with the existing phone-demo certificate and forwards the
 * LiveKit signaling WebSocket to 127.0.0.1:7880.
 */

import fs from 'fs';
import https from 'https';
import { WebSocket, WebSocketServer } from 'ws';

const certPath = process.env.BRIDGE_TLS_CERT;
const keyPath = process.env.BRIDGE_TLS_KEY;
const listenHost = process.env.LIVEKIT_PROXY_HOST || '0.0.0.0';
const listenPort = Number.parseInt(process.env.LIVEKIT_PROXY_PORT || '7883', 10);
const upstreamUrl = process.env.LIVEKIT_UPSTREAM_URL || 'ws://127.0.0.1:7880';

if (!certPath || !keyPath) {
  throw new Error('Set BRIDGE_TLS_CERT and BRIDGE_TLS_KEY to the local HTTPS certificate and key.');
}

if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
  throw new Error('LIVEKIT_PROXY_PORT must be a valid TCP port.');
}

const upstreamBase = new URL(upstreamUrl);
if (upstreamBase.protocol !== 'ws:' || upstreamBase.hostname !== '127.0.0.1') {
  throw new Error('LIVEKIT_UPSTREAM_URL must point to ws://127.0.0.1 so LiveKit stays local to this laptop.');
}

const httpsServer = https.createServer({
  cert: fs.readFileSync(certPath),
  key: fs.readFileSync(keyPath),
  minVersion: 'TLSv1.2',
}, (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', upstream: '127.0.0.1:7880' }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

const webSocketServer = new WebSocketServer({ noServer: true, perMessageDeflate: false });

function closePeer(peer: WebSocket, code: number, reason: Buffer): void {
  if (peer.readyState !== WebSocket.OPEN && peer.readyState !== WebSocket.CONNECTING) return;
  if ([1005, 1006, 1015].includes(code)) {
    peer.close();
  } else {
    peer.close(code, reason);
  }
}

httpsServer.on('upgrade', (req, socket, head) => {
  let destination: URL;
  try {
    destination = new URL(req.url || '/', upstreamBase);
  } catch {
    socket.destroy();
    return;
  }

  // The query string carries LiveKit's short-lived access token. Forward it,
  // but never write it to logs.
  const upstream = new WebSocket(destination, {
    perMessageDeflate: false,
    ...(req.headers.origin ? { headers: { origin: req.headers.origin } } : {}),
  });
  let upgraded = false;

  const failBeforeUpgrade = (message: string): void => {
    if (upgraded || socket.destroyed) return;
    console.error(`[LiveKit proxy] ${message}`);
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    upstream.terminate();
  };

  upstream.once('unexpected-response', (_request, response) => {
    const status = response.statusCode || 502;
    response.resume();
    failBeforeUpgrade(`LiveKit returned HTTP ${status} during signaling setup.`);
  });

  upstream.once('open', () => {
    if (socket.destroyed) {
      upstream.close();
      return;
    }

    webSocketServer.handleUpgrade(req, socket, head, (client) => {
      upgraded = true;

      client.on('message', (data, isBinary) => {
        if (upstream.readyState === WebSocket.OPEN) {
          upstream.send(data, { binary: isBinary });
        }
      });

      upstream.on('message', (data, isBinary) => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(data, { binary: isBinary });
        }
      });

      client.on('close', (code, reason) => closePeer(upstream, code, reason));
      upstream.on('close', (code, reason) => closePeer(client, code, reason));

      client.on('error', () => upstream.terminate());
      upstream.on('error', (error) => {
        console.error('[LiveKit proxy] Upstream signaling error:', error.message);
        closePeer(client, 1011, Buffer.from('LiveKit signaling error'));
      });

      const path = new URL(req.url || '/', 'https://local.invalid').pathname;
      console.log(`[LiveKit proxy] Secure signaling connected (${path}).`);
    });
  });

  upstream.once('error', (error) => {
    failBeforeUpgrade(`Could not reach local LiveKit: ${error.message}`);
  });
});

httpsServer.on('error', (error) => {
  console.error('[LiveKit proxy] HTTPS listener error:', error.message);
  process.exitCode = 1;
});

httpsServer.listen(listenPort, listenHost, () => {
  console.log(`[LiveKit proxy] Secure signaling listening on wss://${listenHost}:${listenPort}`);
  console.log('[LiveKit proxy] Forwarding signaling to ws://127.0.0.1:7880');
});

const shutdown = (): void => {
  console.log('\n[LiveKit proxy] Shutting down.');
  webSocketServer.close();
  httpsServer.close(() => process.exit(0));
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
