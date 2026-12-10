# End-to-End Encryption Design

## Goal and current state

This document describes the E2EE work for direct chats, chat rooms, file
attachments, and room meetings. The hosting work was removed; this branch is
for encryption work only.

Before this E2EE branch, the browser sent plaintext message `content` to the
Node bridge and C++ server, and the server stored it in SQLite. The attachment
bridge also stored original file bytes and metadata. HTTPS/WSS protects
transport links, but does not by itself prevent the chat server from reading
their contents.

E2EE means encryption and decryption happen on participants' devices. The C++
server, Node bridge, database, attachment storage, and LiveKit service should
handle ciphertext only. They will still see some metadata such as sender,
recipient or room, message timing, and ciphertext size.

### Implementation status on this branch

The frontend now has an isolated MLS engine in `frontend/src/crypto/mls.ts`.
It creates device credentials, reports public-key fingerprints, requires an
explicit fingerprint pin before trusting a remote package, encrypts and
decrypts MLS application messages, processes membership commits, and supports
group-state serialization. Its regression tests cover a two-device exchange,
an unpinned identity, state restore, and revocation after a single-member
Remove commit.

The direct-message runtime encrypts new text in MLS after the participants
compare and pin first-contact device fingerprints out of band. Unencrypted
direct frames are not displayed. Direct and room attachment bytes are AES-GCM
encrypted in the browser, uploaded as opaque `application/octet-stream` bytes
with generic server metadata, and described by keys and original file metadata
inside the MLS-protected message. Attachment keys are also wrapped in the local
browser vault for same-device reloads.

Room chat now has an MLS join flow: current members exchange signed device
packages, compare safety codes for a new device, acknowledge verification over
MLS, and a deterministic member distributes the MLS commit and targeted
Welcome. New room messages are MLS encrypted. Room leave events trigger MLS
Remove commits; room messaging and meeting-key access are frozen locally until
the removal commit is processed. A successful rejoin discards a stale local
room epoch and requires a fresh Welcome. This protocol has primitive tests but
has not been validated with several live browser clients or failure/reconnect
testing.

The public WebSocket bridge rejects direct and room message frames unless their
content starts with the versioned MLS message/control envelope. Its attachment
endpoint also rejects plaintext uploads scoped to a direct chat or room. These
checks prevent accidental plaintext downgrade through the browser application;
they do not prove that a malicious custom client put valid MLS ciphertext
behind the marker. The loopback-only C++ server protocol and console client
still accept their legacy plaintext direct/room messages, so local CLI use is
outside this browser E2EE boundary.

Room meetings now configure the LiveKit E2EE worker. The media key is derived
locally from the current MLS epoch exporter, never returned by the meeting-token
endpoint, and indexed by that MLS epoch so a membership commit rotates the
LiveKit key. The overlay polls local MLS state to apply rekeys. This has passed
build and key-derivation/provider tests, but has not yet passed a live multi-user
LiveKit test or tested all supported browsers and screen-share paths.

Newly decrypted direct and room messages are now also cached as ciphertext in
the local browser vault, allowing that same browser profile to render those
messages after reload. This local cache is not synced to another device. Older
messages that were never cached locally, and messages opened on a different
device, remain unreadable history ciphertext. Public broadcast is intentionally
outside this E2EE scope. Do not describe the application as providing complete
E2EE: linked devices, cross-device history recovery, and runtime validation of
the new room and meeting paths are still missing.

The C++ server currently permits only one active socket per username, so
simultaneous multi-device use and linked-device key-package delivery are not
implemented. The current vault is local to one browser profile; it does not
provide secure cross-device history recovery. A user on a new browser cannot
read old MLS history even when signing into the same account.

The engine's group-state serializer returns secret MLS state. The local browser
vault wraps this state before IndexedDB persistence. Its wrapping key is also
stored by the same browser origin, so this protects the serialized database
from casual inspection but does not protect against malicious same-origin code.
A state snapshot must not be copied to two devices that will send independently;
each linked device needs its own MLS identity and group leaf. Multi-device
linking and history recovery are still outstanding.

The branch also stops the C++ server from writing public, direct, or room
message bodies to `chat.log`; regression test 57 checks all three paths. This
does not encrypt existing SQLite history. New direct and room messages are
encrypted by the frontend, while public broadcasts remain plaintext by design.

## Proposed requirements

- Encrypt direct messages and room messages before they reach the server.
- Keep encrypted message history readable on a user's other devices.
- Encrypt attachment bytes before upload; keep names and content types inside
  the encrypted message envelope.
- Encrypt room audio, video, screen share, and meeting data end to end.
- Keep account authentication separate from message-encryption keys. The
  existing login passphrase is sent to the server for authentication, so it
  must not be treated as a secret encryption key.
- Never implement a home-grown key agreement or ratchet.

The open global broadcast is currently public by design and is outside the
initial E2EE scope. System presence, room membership, and call setup also reveal
some metadata. We can revisit those boundaries if the product requires them.

## Proposed cryptographic direction

Use Messaging Layer Security (MLS, RFC 9420) for both two-person chats and
multi-person chat rooms. A direct conversation is an MLS group with two
participants; a room is an MLS group with its current members. One protocol
avoids maintaining separate direct-message and group-message encryption stacks.

For the browser client, the prototype pins `ts-mls` 2.0.0, a TypeScript
implementation of RFC 9420 listed by the MLS working group's implementation
list. The package includes the fix for GHSA-gwp3-968w-m7gv (patched in 1.6.4),
and a regression test checks that a removed member cannot decrypt a later
epoch. The maintainer states that the library has not had a formal security
audit, so treat it as experimental for this demo and do not claim
production-grade security without an independent review. OpenMLS compiled to
WebAssembly remains an alternative if the project is willing to add Rust/WASM
build requirements.

The app must provide a real MLS authentication service that binds each
credential signing key to an account/device identity and checks identity
continuity. Never use `unsafeTestingAuthenticationService` in application
runtime. First-contact identity verification and device linking must establish
that binding without relying on the server alone.

For LiveKit rooms, the implementation enables the LiveKit JavaScript SDK's
E2EE worker and derives its room media key from the authenticated MLS group
state through a client-side key provider. The key is never sent through the
bridge's token endpoint or stored in LiveKit. LiveKit signaling and API calls
remain TLS protected, while E2EE protects media and supported data payloads
from the service. Membership/reconnect edge cases still need live verification.

The current one-to-one call path uses browser WebRTC. WebRTC encrypts media on
its transport, but the app's signaling server relays SDP and ICE information.
To claim protection against an actively malicious signaling server, the call
participants also need an authenticated identity check for that signaling
exchange (or a separate encoded-media E2EE layer).

## Multi-device key model

Each browser installation is a separate cryptographic device with its own
private state. The account password only authenticates the account. A new
device must be linked from an existing trusted device or restored using a
separate user-held recovery secret. The server may relay and store encrypted
state, but must never receive the recovery secret or unwrapped private keys.

Device linking must authenticate the new device and rotate group membership
state. Removing a lost device must also rotate affected conversation and room
keys so that the removed device cannot decrypt future messages. History recovery
and forward secrecy need an explicit policy: a recovery method that restores
old history necessarily grants access to that history and must be protected
separately from ordinary account login.

## Message flow

```mermaid
sequenceDiagram
  participant A as Sender device
  participant S as C++ server / SQLite
  participant B as Recipient devices
  A->>A: Encrypt message with MLS group state
  A->>S: Send ciphertext and routing metadata
  S->>S: Store and relay ciphertext only
  S->>B: Deliver ciphertext and message ID
  B->>B: Verify MLS state, decrypt, then render
  Note over A,B: Keys and plaintext stay on participant devices
```

## Attachments

1. Generate a fresh random file key and nonce on the sender device.
2. Encrypt the file locally with authenticated encryption.
3. Upload ciphertext as an opaque binary blob. The server may check size and
   ciphertext integrity, but must not try to identify the original MIME type by
   inspecting encrypted bytes.
4. Put the file key, nonce, original filename, MIME type, and attachment ID in
   the encrypted MLS message.
5. The recipient downloads the ciphertext and decrypts it locally before
   previewing or saving it.

The encrypted attachment path stores opaque bytes with generic filename and
MIME metadata. The original filename, MIME type, category and file key travel
inside the MLS message. The server still sees file size, timing, sender and
conversation routing metadata.

## Room meeting media

```mermaid
flowchart LR
  A[Participant device] -->|MLS-protected chat and key state| R[Chat relay]
  A -->|E2EE-encrypted audio, video, screen share| L[LiveKit SFU]
  B[Other participant devices] -->|E2EE-encrypted media| L
  L -->|Forwards ciphertext| B
  R -. never receives media key .-> L
```

The LiveKit client configures E2EE before connecting and refuses to publish if
key setup fails. Camera, microphone and screen-share tracks use the E2EE worker;
meeting control data travels through LiveKit's encrypted data channel. Room
membership commits change the derived key epoch. If local room membership is
cleared, the overlay disconnects rather than using an unestablished key.

## Required server changes

- Add device identity and public-key-package delivery/storage. Private keys and
  recovery secrets never enter C++ or bridge code.
- Store and relay MLS ciphertext, commits, and welcomes as opaque payloads.
- Keep existing ownership and room-membership checks, but stop logging message
  bodies. Logs should contain only safe metadata and error codes.
- Keep history pagination and message IDs, but return ciphertext to clients for
  local decryption.
- Set explicit ciphertext frame-size limits; encryption and encoding add
  overhead to the current 16 KiB wire limit.
- Add an encrypted attachment storage route that does not expose plaintext file
  metadata or attempt plaintext MIME sniffing.

## Rollout stages

1. **Direct chat:** Verify the two-client browser handshake, safety code,
   ciphertext at the server, and same-device persisted state.
2. **Room chat and attachments:** Run live 2–5 client join, send, leave,
   removal, reconnect and missed-commit scenarios; verify only ciphertext is
   stored and every participant fails closed on membership divergence.
3. **Room meetings:** Run multiple LiveKit clients and verify camera, audio,
   screen share, meeting data, late joins, and media-key rotation after leave.
4. **Device identity and linking:** Add per-device credentials, multi-session
   server routing, trusted-device linking/recovery, and a policy for history.
5. **History recovery:** Decrypt authorized past direct and room ciphertext on
   a linked device using a reviewed, user-controlled recovery design.
6. **Migration and review:** Clearly label old history as pre-E2EE. Existing
   plaintext messages and uploaded files cannot be made retroactively E2EE;
   they require a separate user-controlled migration or deletion policy.

## Acceptance criteria

- A server/database/bridge inspection shows only ciphertext for new direct and
  room message bodies and uploaded file bytes.
- A client with no conversation key cannot read current or historical
  ciphertext.
- An authorized second device can be linked and decrypt the history covered by
  the user's recovery policy; an unlinked device cannot. **Not implemented.**
- Adding or removing a room participant updates group keys, and removed devices
  cannot decrypt later content.
- Wrong, missing, or stale keys fail visibly; the client never silently falls
  back to plaintext.
- Room audio, video, screen share, and supported meeting data remain encrypted
  through LiveKit, with E2EE enabled on every participant client.
- Existing pre-E2EE history is labeled accurately and is not represented as
  protected by the new feature.

## References

- [RFC 9420: Messaging Layer Security](https://www.rfc-editor.org/rfc/rfc9420)
- [ts-mls browser support and security disclaimer](https://github.com/LukaJCB/ts-mls)
- [GHSA-gwp3-968w-m7gv fixed-version advisory](https://github.com/LukaJCB/ts-mls/security/advisories/GHSA-gwp3-968w-m7gv)
- [MLS working group implementation list](https://github.com/mlswg/mls-implementations/blob/main/implementation_list.md)
- [LiveKit encryption overview](https://docs.livekit.io/transport/encryption/)
- [MDN: WebRTC data-channel security](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Using_data_channels)
