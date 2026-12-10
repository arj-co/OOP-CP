# Room Video Meetings

## Goal

Turn an existing chat room into a place where several room members can join one
shared audio/video meeting. The chat room remains the place for text and media
messages. The meeting is an optional real-time media session attached to that
room.

The first delivery is a usable group-call foundation. It includes join/leave,
microphone and camera controls, a participant video grid, and connection/error
states. Screen sharing, reactions, and raised hands are planned follow-up work.

## Why the media server is separate

The current one-to-one call uses browser WebRTC directly between two people and
the bridge relays offer/answer/ICE signaling. Extending that design into a
group mesh would make every browser send a separate copy of its video to every
other participant. That grows device and network load quickly.

Room meetings use LiveKit, an SFU (selective forwarding unit). Each browser
sends its audio/video tracks once to the SFU, and the SFU forwards tracks to the
other meeting participants. The C++ chat server continues to handle room
membership and chat; it does not carry audio or video.

## Architecture

```mermaid
flowchart LR
    A[Browser A] -->|HTTPS/WSS chat and auth| B[Node bridge]
    B -->|Authenticated TCP request| C[C++ chat server]
    C -->|Verifies current room membership and returns room instance ID| B
    B -->|Short-lived room-scoped token| A
    A <-->|WebRTC audio/video tracks| D[LiveKit SFU]
    E[Browser B] -->|HTTPS/WSS chat and auth| B
    B -->|Authenticated TCP request| C
    B -->|Short-lived room-scoped token| E
    E <-->|WebRTC audio/video tracks| D
    A <-->|Room text/media messages| C
    E <-->|Room text/media messages| C
```

The browser never receives LiveKit's API secret. It asks the authenticated
bridge for a short-lived token. Before issuing one, the bridge asks the C++
server to validate membership on that user's authenticated TCP connection.
The C++ server returns the active room's canonical name and unique instance
ID. The instance ID prevents a deleted room and a later room with the same
name from accidentally sharing a meeting.

LiveKit participant identities use the server-assigned account ID, not a
user-controlled value. A meeting room is scoped to one active chat-room
instance. Tokens grant joining, publishing, subscribing, and data publishing
only in that one media room.

## Join flow

```mermaid
sequenceDiagram
    actor User
    participant UI as ChatDesk browser
    participant Bridge as HTTPS/WSS bridge
    participant Chat as C++ TCP server
    participant SFU as LiveKit
    User->>UI: Choose Join video meeting in a joined room
    UI->>Bridge: Request meeting token for room name
    Bridge->>Chat: room_members_req on this authenticated session
    Chat->>Chat: Check socket is a current room member
    Chat-->>Bridge: Canonical room, members, room instance ID
    Bridge-->>UI: LiveKit URL and short-lived scoped token
    UI->>User: Request camera/microphone permission
    UI->>SFU: Connect and publish local tracks
    SFU-->>UI: Other participant tracks and presence
```

If the user leaves the chat room or their authenticated connection closes,
they cannot obtain a new meeting token. A token already issued is short-lived;
the room-instance ID isolates any later room created with the same name.

## Phases

### Implementation status

Phase 1 and the core Phase 2 meeting controls are implemented in the current
working tree. A three-participant local meeting has been confirmed. Desktop
screen sharing, reactions, and raised hands are now available; the optional
meeting chat panel and Phase 3 host controls remain planned work.

### Phase 1 — Group audio/video foundation

- A joined room offers a Join video meeting action.
- A meeting view shows local and remote camera tiles and participant names.
- Participants can mute/unmute, turn their camera on/off, and leave.
- Connection, reconnecting, media permission, and provider configuration
  failures are shown in the meeting view.
- The bridge issues tokens only after the C++ server confirms current room
  membership.
- One-to-one calling remains a separate feature and keeps its existing
  peer-to-peer signaling path.

### Phase 2 — Meeting interaction

- [x] Screen sharing, initially optimized for desktop browsers; other
  participants can watch the shared screen.
- [x] Emoji reactions as temporary, room-wide data messages.
- [x] Raise/lower hand with a visible participant tile indicator.
- [ ] Optional meeting chat panel can reuse the existing room chat rather than
  duplicating persisted messages.

### Phase 3 — Host and presentation controls

- Host/moderator role, remove participant, and lock meeting.
- Larger-room layout and active-speaker focus.
- Polls/Q&A and other presentation activities if the project needs them.
- Captions and recording require a separate privacy, consent, and storage
  design before implementation.

## Configuration and demo setup

The bridge requires `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`
to issue meeting tokens. These are server-side values and must never use a
`VITE_` prefix or be sent to the browser. Until configured, the application can
show the meeting UI but must clearly report that group meetings are not set up.

The chat bridge/frontend still need HTTPS/WSS for camera and microphone access
on phones. The browser also needs network access to the LiveKit service. A LAN
demo therefore needs the laptop, demo devices, and LiveKit service to be
reachable; deployment on a different network remains separate work.

### Local Windows demo

The local demo can run without Docker or a cloud account. Download the official
Windows LiveKit server binary into the ignored `bin/livekit/` directory, then
run it from the repository root. Use the laptop's current Wi-Fi IPv4 address
for `<LAN-IP>`:

```powershell
.\bin\livekit\livekit-server.exe --dev --node-ip <LAN-IP> --udp-port 7882
```

LiveKit's signaling API stays on `127.0.0.1:7880`. The local TLS WebSocket
proxy in `bridge/src/local-livekit-proxy.ts` exposes it to HTTPS browsers at
`wss://<LAN-IP>:7883`, using the same phone-demo certificate as the app. In a
second PowerShell window, start the proxy from `bridge/`:

```powershell
Set-Location .\bridge
$env:BRIDGE_TLS_CERT = (Resolve-Path '..\certs\phone-demo.pem').Path
$env:BRIDGE_TLS_KEY = (Resolve-Path '..\certs\phone-demo-key.pem').Path
npm run livekit:local-proxy
```

In a third PowerShell window, configure and start the chat bridge:

```powershell
Set-Location .\bridge
$env:BRIDGE_TLS_CERT = (Resolve-Path '..\certs\phone-demo.pem').Path
$env:BRIDGE_TLS_KEY = (Resolve-Path '..\certs\phone-demo-key.pem').Path
$env:LIVEKIT_URL = 'wss://<LAN-IP>:7883'
$env:LIVEKIT_API_KEY = 'devkey'
$env:LIVEKIT_API_SECRET = 'secret'
npm run dev -- --host 0.0.0.0 --port 8081 --tcp-host 127.0.0.1 --tcp-port 8080
```

Open the app on the phone at `https://<LAN-IP>:5173`.

For phone access on Windows, allow inbound TCP 7883 (the Node proxy), TCP 7881
(LiveKit media fallback), and UDP 7882 (LiveKit media) from `LocalSubnet` on
the active network profile. Do not open TCP 7880 to the LAN; only the local
proxy needs it. LiveKit's `devkey`/`secret` pair is for this closed-network
demo only and must not be exposed to the public internet.

## Current limits

- The chat application's room membership is in-memory. The LiveKit room uses
  its numeric room-instance ID so recreated chat rooms are isolated.
- Leaving the app's chat room prevents requesting another token, but a token
  already issued remains valid until expiry unless LiveKit is asked to remove
  the participant. Active token revocation/moderation is a later control.
- Screen sharing, emoji reactions, raised hands, recording, and calls with
  large participant counts are not part of Phase 1.
