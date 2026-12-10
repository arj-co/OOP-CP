# Secure WebSocket-to-TCP Bridge

The bridge accepts browser connections over HTTPS/WSS on port `8081` and maps
each WebSocket to a dedicated TCP connection to the C++ server on `127.0.0.1`
port `8080`. The C++ server is loopback-only, so its plaintext backend link
never crosses the LAN. Account and certificate setup is documented in
[`docs/PHASE2_SETUP.md`](../docs/PHASE2_SETUP.md).

## Configuration

| Setting | Environment variable | Default | Description |
|---|---|---:|---|
| Bridge host | `BRIDGE_HOST` | `0.0.0.0` | Interface for HTTPS/WSS clients. |
| Bridge port | `BRIDGE_PORT` / `PORT` | `8081` | HTTPS/WSS listening port. |
| TLS certificate | `BRIDGE_TLS_CERT` | required | Certificate whose names include the browser URL host/IP. |
| TLS private key | `BRIDGE_TLS_KEY` | required | Private key for the bridge certificate. |
| C++ host | `TCP_HOST` | `127.0.0.1` | Keep this on loopback. |
| C++ port | `TCP_PORT` | `8080` | Local C++ server port. |
| Max frame | `MAX_PAYLOAD_SIZE` | `16384` | Maximum newline-framed request size in bytes. |
| Ping interval | `PING_INTERVAL_MS` | `30000` | WebSocket heartbeat interval; `0` disables it. |
| LiveKit server URL | `LIVEKIT_URL` | unset | WebSocket URL for the LiveKit SFU, such as `wss://meet.example.com`. |
| LiveKit API key | `LIVEKIT_API_KEY` | unset | Server-side key used to sign room meeting tokens. |
| LiveKit API secret | `LIVEKIT_API_SECRET` | unset | Server-side secret; never expose it to the browser. |

The bridge refuses to start without a certificate and private key. It supports
TLS 1.2 and newer. Do not configure an unencrypted WebSocket fallback.

## Start locally

1. Start the C++ server from the repository root:

   ```powershell
   .\build\chat_server.exe 8080 .\chat_history.db
   ```

2. Set certificate paths and start the bridge:

   ```powershell
   $env:BRIDGE_HOST = '0.0.0.0'
   $env:BRIDGE_TLS_CERT = 'C:\path\to\certs\chat-demo.pem'
   $env:BRIDGE_TLS_KEY = 'C:\path\to\certs\chat-demo-key.pem'
   Set-Location bridge
   npm run dev
   ```

3. Start the frontend with HTTPS too. See the certificate setup and exact
   commands in [`docs/PHASE2_SETUP.md`](../docs/PHASE2_SETUP.md).

The health endpoint is `https://localhost:8081/health`. Browser clients use
`wss://<laptop-host-or-IP>:8081`; the frontend defaults to the same hostname
from which it was opened. Set `VITE_CHAT_BRIDGE_URL` to override it.

## LAN demo

Use a certificate trusted by the laptop and each demo device, with the laptop's
LAN IP address in its subject alternative names. Open
`https://<laptop-LAN-IP>:5173` on the device. Allow inbound firewall access to
ports `5173` and `8081`. Keep backend port `8080` closed to the LAN. Do not
share a certificate authority's private key when installing trust on demo
devices.

The console client connects directly to `127.0.0.1:8080` on the server machine;
it is not a remote-network client.

## Room video meetings

Group video meetings use LiveKit separately from the chat server. Set
`LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in the bridge
environment. The bridge asks the C++ server to confirm room membership before
issuing a five-minute, room-scoped token. Without these values, the app reports
that group meetings are not configured.

The LiveKit service must be reachable by every meeting device. In particular,
a phone cannot use a LiveKit URL that resolves only to `localhost` on the
laptop. See [`ROOM_VIDEO_MEETINGS.md`](../docs/ROOM_VIDEO_MEETINGS.md) for the
meeting flow and later feature phases.

## Integration tests

Run `npm test` from `bridge` or `frontend`. The tests create and remove a
short-lived self-signed loopback certificate with OpenSSL; set `OPENSSL_BIN`
if the executable is not on `PATH`.
