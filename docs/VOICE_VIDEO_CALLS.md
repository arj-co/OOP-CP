# Voice and Video Calling

## Goal

Add live one-to-one voice and video calls to the browser chat application. A call is started from a direct message with an online user. The first release supports voice or video, accepting and declining an incoming call, canceling an outgoing call, hanging up, muting the microphone, and turning the camera on or off.

The existing photo and video feature sends recorded or selected files. It does not stream live media. Calls use WebRTC and do not upload call audio or video to the attachment service.

## Requirements

### User features

- Start a voice call or video call from a direct chat.
- Show the recipient an incoming call with caller and call type.
- Let the recipient accept or decline.
- Let the caller cancel while the call is ringing.
- Let either participant hang up after acceptance.
- Show clear ringing, connecting, active, ended, busy, timeout, and connection-failed states.
- Let participants mute/unmute their microphone and turn their camera off/on.
- Release the camera, microphone, peer connection, timers, and signaling state when the call ends or the connection drops.
- Support one active call per account in the first release. Both participants must be online.

### Privacy, security, and network

- Require an authenticated chat session for every call action.
- The signaling service validates the call ID and only relays signaling between the two participants in that call.
- Do not write SDP offers, ICE candidates, credentials, or media content to application logs or chat history.
- Serve the app and WebSocket bridge over trusted HTTPS/WSS. Browsers require a secure context and user permission for microphone and camera access.
- Use STUN to discover possible network routes and TURN as a relay fallback. A STUN-only setup may work on many networks but cannot guarantee connections through restrictive NATs or firewalls.
- Keep TURN shared secrets on the bridge host. When configured, the bridge issues short-lived TURN credentials to authenticated users.
- WebRTC carries media directly between browsers when possible, or through TURN when necessary. The C++ TCP chat server carries no live audio/video.

## Architecture in this project

The React browser already connects to the Node bridge using WSS. The bridge already knows which authenticated browser session is connected to which username. The bridge routes ephemeral call invitations and WebRTC signaling between those authenticated sessions. The existing C++ server continues handling accounts, chat messages, rooms, and history.

```mermaid
flowchart LR
    A[Caller browser<br/>React + WebRTC] <-->|WSS: invite, accept,<br/>SDP, ICE candidates| B[Node bridge<br/>authenticated signaling]
    B <-->|WSS: invite, accept,<br/>SDP, ICE candidates| C[Recipient browser<br/>React + WebRTC]
    A <-->|Encrypted media<br/>direct when possible| C
    A -. relay if direct path fails .-> D[TURN service]
    D -. relay media .-> C
    A --> E[Microphone and camera]
    C --> F[Microphone and camera]
    B <-->|Existing loopback TCP chat connection| G[C++ chat server]
```

The bridge is used for call setup only. It must not relay SDP or ICE to other users, and it does not carry the live media stream.

## Call flow

```mermaid
sequenceDiagram
    participant A as Caller browser
    participant B as Node bridge
    participant C as Recipient browser
    participant T as STUN/TURN service

    A->>B: call_start(to, audio or video)
    B->>B: Check identity, online status, and busy state
    B->>A: call_outgoing(call_id)
    B->>C: call_incoming(call_id, caller, mode)
    C->>B: call_accept(call_id)
    B->>A: call_accepted(call_id)
    B->>C: call_accepted(call_id)
    A->>A: Request device permission; create WebRTC offer
    A->>B: call_signal(offer)
    B->>C: call_signal(offer)
    C->>C: Set offer; create WebRTC answer
    C->>B: call_signal(answer)
    B->>A: call_signal(answer)
    A->>B: call_signal(ICE candidate)
    B->>C: call_signal(ICE candidate)
    C->>B: call_signal(ICE candidate)
    B->>A: call_signal(ICE candidate)
    A->>T: Find a viable route
    C->>T: Find a viable route
    A<<->>C: Encrypted live audio/video after ICE connects
    A->>B: call_end(call_id)
    B->>C: call_ended(call_id)
```

If the recipient declines, the caller is notified and the call state is cleared. If nobody answers before the ring timeout, both browsers are notified. If either browser disconnects, the bridge clears the call and notifies the other participant.

## Current implementation status

The first implementation is now in the codebase:

- A direct-message header offers voice and video call buttons for online users.
- The bridge handles authenticated invitations, incoming calls, accept/decline, cancel, hangup, busy/offline responses, a 30-second ring timeout, and disconnect cleanup.
- SDP and ICE signaling is routed only between the two sessions attached to that call. Call frames are intercepted before forwarding to the C++ TCP server, so they are not stored as chat history.
- The browser uses `getUserMedia()` and `RTCPeerConnection`, with microphone mute, camera toggle, local/remote video, and microphone-only fallback when camera capture fails.
- The authenticated ICE configuration endpoint uses the configured STUN servers and creates short-lived coturn REST credentials when TURN is configured.

The implementation still needs a two-account browser check for ringing and call controls, then same-network and cross-network media checks. Cross-network reliability requires a reachable TURN service; TURN is not included in the repository by default.

## Implementation stages

1. **Implemented:** call signaling and lifecycle, one-to-one WebRTC voice/video, and optional ICE/TURN configuration.
2. **Next:** two-account browser checks for accept/reject/cancel/timeout, microphone/camera permissions, audio/video controls, and disconnect cleanup.
3. **Then:** same-network and cross-network checks, including a forced TURN relay test once a TURN service is configured.

Group calls, screen sharing, recording, call history, and offline calls are outside the first release. Group calls should be planned separately and will normally need an SFU media service rather than direct peer-to-peer mesh.

## Demo configuration

The bridge will accept these optional environment values:

- `STUN_URLS`: comma-separated STUN URLs. A default public STUN URL may be used for development, but its availability is not guaranteed.
- `TURN_URLS`: comma-separated TURN URLs.
- `TURN_SHARED_SECRET`: coturn REST shared secret. Keep this only in the bridge environment; never commit it or put it in frontend variables.
- `TURN_CREDENTIAL_TTL_SECONDS`: lifetime for generated TURN credentials.

Without TURN configured, calls may still connect where a direct route is possible. For reliable cross-network demos, configure a reachable TURN service and test through the same networks expected at presentation time.

## References

- [MDN: Signaling and video calling](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Signaling_and_video_calling)
- [MDN: WebRTC connectivity](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Connectivity)
- [MDN: `getUserMedia()`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)
