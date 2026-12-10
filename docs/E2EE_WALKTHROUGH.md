# ChatDesk E2EE in plain language

A walkthrough for presenting the project. It covers what our code does and which
file does it. It does not explain the internals of MLS; we use a library for that
(`ts-mls`, an implementation of RFC 9420) and it has **not** been independently
audited, so this is a course project, not production-grade encryption.

## The problem

HTTPS only protects the wire. Before this work, the browser sent readable text to
the Node bridge, the C++ server forwarded it, and SQLite stored it. Anyone with
access to the server could read everything.

End-to-end encryption moves encrypt and decrypt into the browser. The bridge, the
C++ server, the database, the file store and the video relay now only carry bytes
they cannot read. They still see who talks to whom, when, and how much.

## Five ideas

### 1. Every browser has its own keys
On first sign-in the browser generates a key pair. The private half is stored in
IndexedDB, encrypted with a key the browser will not export. It never leaves the
device. *Files:* `frontend/src/crypto/mls.ts`, `frontend/src/crypto/vault.ts`.

### 2. A conversation is a group with a shared, changing key
A direct chat is a group of two accounts; a room is a larger group. MLS gives the
group a shared secret. Whenever someone is added or removed, a "commit" replaces
that secret, so a removed member cannot read later messages and a new member
cannot read earlier ones. On the wire a message looks like `MLS1:<base64>`.
*Files:* `frontend/src/crypto/mls.ts`, `frontend/src/crypto/wire.ts`,
`frontend/src/hooks/useChatSocket.ts`.

### 3. Safety codes stop the server from swapping keys
The server hands out public keys, so a dishonest server could hand out its own.
To catch that, both users see a short number computed from a hash of their two
account keys. They compare it outside the app (in person, on a call). If it
matches, nobody is in the middle. Until a contact is verified, their messages are
not shown, and if their key later changes the app asks again instead of silently
accepting it. *Files:* `frontend/src/crypto/account.ts`, `frontend/src/crypto/session.ts`,
`frontend/src/components/SecurityView.tsx`.

### 4. One recovery key ties a person's devices together
At registration the browser shows a recovery key once. From it the browser derives
(a) a signing key that signs the list of that account's devices and (b) a key that
encrypts the history backup. To add a laptop or phone you type the recovery key
there; that device adds itself to the signed list. Revoking a device signs a new
list without it, and other people's browsers stop encrypting to it. The server
cannot add a device because it cannot produce the signature. Lose the recovery key
and all devices, and the history is gone; nobody can reset it.
*Files:* `frontend/src/crypto/account.ts`, `frontend/src/crypto/session.ts`,
`bridge/src/e2ee-directory.ts`.

### 5. Files and calls reuse the conversation key
- **Files:** the browser encrypts the file with a fresh random AES-GCM key, uploads
  the ciphertext, and sends the key, real filename and type inside the encrypted
  chat message. The server stores an anonymous blob. *File:* `frontend/src/crypto/attachments.ts`.
- **1:1 calls:** the call setup data (WebRTC offer, answer, network candidates) is
  sent as an encrypted message to the verified contact, so the server cannot
  redirect the call to itself. *File:* `frontend/src/hooks/useChatSocket.ts`.
- **Meetings:** each video frame is encrypted with a key derived from the room's
  current group secret. When membership changes, the key changes. The LiveKit
  relay forwards frames it cannot decode. *Files:* `frontend/src/crypto/livekit.ts`,
  `frontend/src/components/GroupMeetingOverlay.tsx`.

## What each server piece does now

| Piece | Sees | Enforces |
| --- | --- | --- |
| C++ server | sender, recipient or room, time, ciphertext | accounts, routing to every device of an account (up to 8), history |
| Node bridge | the same, plus encrypted file blobs | rejects any DM or room message that is not `MLS1:`/`MLSCTL1:`, rejects unsealed call signaling |
| Key directory (in the bridge) | public keys, signed device lists, encrypted backups | one account cannot overwrite another's records; rate limits |
| LiveKit | encrypted media packets | nothing security-relevant |

## How we know it works

Unit tests (`npm run test:e2ee` in `frontend`, `npm run test:e2ee-directory` in
`bridge`) cover the crypto helpers and the directory rules. The live tests in
`tests/live/` drive real Chrome instances against the real servers and check, among
other things:

- an unverified contact's message is not displayed;
- the database holds only `MLS1:` rows for browser DMs and rooms;
- a second device links with the recovery key, restores history, and stops
  receiving after it is revoked;
- a member who leaves a room cannot read what follows;
- a tampered file fails to decrypt and a non-member cannot download it;
- a meeting observer with a valid LiveKit token but no room key receives packets
  and decodes zero frames;
- replayed or bit-flipped ciphertext is rejected, and chats survive a server restart.

## Honest limits

- `ts-mls` is unaudited and so is our use of it. No production claims.
- The public "Global" channel and the C++ console client are plaintext by design.
- The server still sees metadata: who, when, how often, message sizes.
- Whoever controls the web server could ship altered JavaScript. E2EE in a web app
  always trusts the code it was served.
- A revoked device keeps whatever it already decrypted.
- Messages that existed before this work are stored in plaintext and are labelled
  as not encrypted.

## Likely questions

**Why not just encrypt the database?** The server would hold the key, so it could
still read everything.

**Why MLS and not one shared password per room?** A shared password never changes
when someone leaves. MLS re-keys on every membership change and scales to groups.

**What if the server lies about someone's key?** The safety codes will not match.

**Can an admin read messages?** Not message contents, files or media for browser
DMs and rooms. They can see metadata, and they can read the Global channel.
