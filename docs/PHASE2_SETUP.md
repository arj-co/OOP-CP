# Phase 2: Accounts, Identity, and Secure Local Demo

Phase 2 adds persistent accounts and password sign-in. Account passwords are
hashed with Argon2id and are never written to logs. Login attempts are
throttled. Existing message rows are kept; old rows keep their saved display
names and are not assigned to accounts created later.

## Connection security

The browser app and bridge both require HTTPS/WSS. The C++ chat server binds to
`127.0.0.1` only. The browser connects to the bridge over WSS, and the bridge
forwards frames to the C++ server over loopback on the same laptop. Do not
expose port `8080` to the LAN. The console client is also local to the server
machine; phones and other devices use the browser app.

Use a certificate trusted by the laptop and each demo device, with the laptop's
LAN IP address in the certificate's subject alternative names. A local
development certificate tool such as [mkcert](https://github.com/FiloSottile/mkcert)
can create locally trusted certificates and does not configure the servers for
you. Install the local CA on each device that will browse to the app. Never copy
or share mkcert's CA private key; only the CA certificate is needed to establish
trust on another device. See the [mkcert project guidance](https://github.com/FiloSottile/mkcert#readme)
and [web.dev's local HTTPS guide](https://web.dev/articles/how-to-use-local-https).

Example certificate commands (replace the sample IP with the laptop's LAN IP):

```powershell
mkcert -install
New-Item -ItemType Directory -Force certs
mkcert -cert-file certs/chat-demo.pem -key-file certs/chat-demo-key.pem localhost 127.0.0.1 192.168.1.50
```

Install/trust mkcert's `rootCA.pem` on each demo device using that device's
certificate settings. Keep `rootCA-key.pem` private. If the laptop's LAN IP
changes, generate a certificate that includes the new IP and restart the app.

## Start the app on Windows

First build the C++ server and client with CMake. The Argon2 development package
is required; for an MSYS2 UCRT64 environment install it with:

```bash
pacman -S mingw-w64-ucrt-x86_64-argon2
```

Then start the C++ server from the repository root:

```powershell
.\build\chat_server.exe 8080 .\chat_history.db
```

In a second PowerShell window, configure the same certificate and start the
bridge:

```powershell
$env:BRIDGE_HOST = '0.0.0.0'
$env:BRIDGE_PORT = '8081'
$env:TCP_HOST = '127.0.0.1'
$env:TCP_PORT = '8080'
$env:BRIDGE_TLS_CERT = 'C:\path\to\certs\chat-demo.pem'
$env:BRIDGE_TLS_KEY = 'C:\path\to\certs\chat-demo-key.pem'
Set-Location bridge
npm run dev
```

In another PowerShell window, start the HTTPS frontend. The LAN-facing
development server uses the same certificate:

```powershell
$env:VITE_TLS_CERT = 'C:\path\to\certs\chat-demo.pem'
$env:VITE_TLS_KEY = 'C:\path\to\certs\chat-demo-key.pem'
Set-Location frontend
npm run dev
```

Open `https://<laptop-LAN-IP>:5173` on the laptop or a trusted device. The
browser connects to `wss://<laptop-LAN-IP>:8081`. Allow inbound firewall access
to ports `5173` and `8081`; keep backend port `8080` local. The bridge health
endpoint is available at `https://<laptop-LAN-IP>:8081/health`.

## Account behavior

- Usernames are 1–32 ASCII letters, digits, `_`, or `-`, unique without regard
  to letter case.
- New passphrases must be 8–256 UTF-8 bytes. No character-class rules are
  imposed.
- Login responses use the same error for an unknown username and a wrong
  passphrase. Repeated failures from an IP are temporarily throttled.
- A registered account can have one active connection at a time.
- Older v0 clients receive a server-assigned guest name and can use public chat
  only. Username-only structured `register_req` is rejected.
- Direct-message history is queried using stable account IDs. Historical rows
  with no account IDs remain unassigned and are excluded from account-to-account
  private history.

## Build dependency

CMake requires the Argon2 development headers and library. On Debian/Ubuntu,
install `libargon2-dev`; on macOS, install `argon2` with Homebrew; on MSYS2
UCRT64, install `mingw-w64-ucrt-x86_64-argon2`.
