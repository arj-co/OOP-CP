/**
 * Account identity, device linking/revocation, multi-device direct messages,
 * and recovery, exercised against the real bridge directory implementation
 * (which plays the part of an untrusted server).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { E2eeDirectory } from '../../bridge/src/e2ee-directory.ts';
import {
  decryptBackup, deriveAccountKeys, deriveSafetyCode, encryptBackup, formatRecoveryKey,
  generateRecoveryKey, parseRecoveryKey, signManifest, verifySignedManifest, type DeviceManifest,
} from '../src/crypto/account.ts';
import type { EncryptedAttachmentDescriptor } from '../src/crypto/attachments.ts';
import type { E2eeDirectoryClient } from '../src/crypto/directory.ts';
import { MlsCryptoDevice } from '../src/crypto/mls.ts';
import { E2eeSession } from '../src/crypto/session.ts';
import type { LocalMlsDevice } from '../src/crypto/vault.ts';
import type { HistoryEntry } from '../src/types.ts';

function memoryStore(device: MlsCryptoDevice): LocalMlsDevice {
  let meta: unknown;
  const history = new Map<string, HistoryEntry>();
  let secrets: Record<string, EncryptedAttachmentDescriptor> = {};
  return {
    device,
    async persist() { /* state lives in memory for the test */ },
    async getAttachmentSecret(id) { return secrets[id]; },
    async storeAttachmentSecret(id, descriptor) { secrets[id] = descriptor; },
    async cacheHistoryEntry(entry) { history.set(entry.msg_id, entry); },
    async getCachedHistory(ids) { return new Map(ids.filter(id => history.has(id)).map(id => [id, history.get(id)!])); },
    async loadMeta<T>() { return meta === undefined ? undefined : structuredClone(meta) as T; },
    async saveMeta<T>(value: T) { meta = structuredClone(value); },
    async exportHistory() { return Array.from(history.values()); },
    async exportAttachmentSecrets() { return { ...secrets }; },
    async importAttachmentSecrets(imported) { secrets = { ...imported, ...secrets }; },
  };
}

interface Server {
  directory: E2eeDirectory;
  /** When set, the "server" rewrites answers to simulate an attack. */
  tamper: { manifestFor?: (account: string) => { manifest: string; signature: string } | null | undefined };
}

function newServer(): Server {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdesk-e2ee-'));
  return { directory: new E2eeDirectory(dir), tamper: {} };
}

function clientFor(server: Server, account: string): E2eeDirectoryClient {
  const d = server.directory;
  return {
    async getManifest(target) {
      const forged = server.tamper.manifestFor?.(target);
      return forged !== undefined ? forged : d.getManifest(target);
    },
    async putManifest(signed, reset) { d.putManifest(account, signed, reset); },
    async putKeyPackages(deviceId, packages, fallback) { return d.putKeyPackages(account, deviceId, packages, fallback); },
    async claimKeyPackages(target) { return d.claimKeyPackages(target, account); },
    async postMailbox(toAccount, toDevice, payload) { d.postMailbox(toAccount, toDevice, account, payload); },
    async drainMailbox(deviceId) { return d.drainMailbox(account, deviceId); },
    async putBackup(deviceId, blob) { d.putBackup(account, deviceId, blob); },
    async getBackups() { return d.getBackups(account); },
  };
}

async function newDevice(server: Server, account: string): Promise<{ session: E2eeSession; store: LocalMlsDevice }> {
  const device = await MlsCryptoDevice.create({ account, deviceId: crypto.randomUUID() });
  const store = memoryStore(device);
  const session = new E2eeSession(account, store, clientFor(server, account));
  await session.start();
  return { session, store };
}

/** Both people compare the safety code and confirm it. */
async function verifyEachOther(a: E2eeSession, b: E2eeSession): Promise<void> {
  const aSees = await a.describeContact(b.account);
  const bSees = await b.describeContact(a.account);
  assert.equal(aSees.safetyCode, bSees.safetyCode, 'both sides must show the same safety code');
  await a.verifyContact(b.account, aSees.fingerprint!);
  await b.verifyContact(a.account, bSees.fingerprint!);
}

test('recovery key text round-trips and rejects typos in length', () => {
  const key = generateRecoveryKey();
  const text = formatRecoveryKey(key);
  assert.match(text, /^([A-Z0-9]{4}-){12}[A-Z0-9]{4}$/);
  assert.deepEqual(parseRecoveryKey(text.toLowerCase().replace(/-/g, ' ')), key);
  assert.throws(() => parseRecoveryKey(text.slice(2)), /52 letters/);
});

test('device list signature binds account, devices, and key', async () => {
  const keys = await deriveAccountKeys(generateRecoveryKey());
  const manifest: DeviceManifest = {
    v: 1, account: 'alice', account_key: keys.publicKey, version: 1,
    devices: [{ id: 'device-0001', fingerprint: 'ab'.repeat(32), added_at: 1 }], revoked: [], updated_at: 1,
  };
  const signed = await signManifest(keys, manifest);
  assert.equal((await verifySignedManifest(signed, 'Alice')).version, 1);
  await assert.rejects(() => verifySignedManifest(signed, 'mallory'), /different account/);
  const forged = { ...signed, manifest: signed.manifest.replace('ab'.repeat(32), 'cd'.repeat(32)) };
  await assert.rejects(() => verifySignedManifest(forged, 'alice'), /signature is invalid/);
});

test('backup is unreadable without the recovery key and detects tampering', async () => {
  const keys = await deriveAccountKeys(generateRecoveryKey());
  const other = await deriveAccountKeys(generateRecoveryKey());
  const blob = await encryptBackup(keys.backupKey, 'alice', 'secret history');
  assert.equal(await decryptBackup(keys.backupKey, 'alice', blob), 'secret history');
  assert.ok(!atob(blob).includes('secret history'));
  await assert.rejects(() => decryptBackup(other.backupKey, 'alice', blob));
  await assert.rejects(() => decryptBackup(keys.backupKey, 'bob', blob));
  const flipped = blob.slice(0, 20) + (blob[20] === 'A' ? 'B' : 'A') + blob.slice(21);
  await assert.rejects(() => decryptBackup(keys.backupKey, 'alice', flipped));
});

test('two verified users exchange direct messages; nothing is sent before verification', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  assert.equal((await alice.session.snapshot()).status, 'ready');
  assert.ok((await alice.session.snapshot()).unsavedRecoveryKey, 'first device must show a recovery key');

  // Unverified: the send waits for the user, and declining fails closed.
  const blocked = alice.session.encryptDirect('bob', 'too early');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual((await alice.session.snapshot()).verificationRequests, ['bob']);
  alice.session.declineVerification('bob');
  await assert.rejects(blocked, /not verified/);

  await verifyEachOther(alice.session, bob.session);
  const first = await alice.session.encryptDirect('bob', 'hello bob');
  assert.equal(await bob.session.decryptDirect('alice', first), 'hello bob');
  const reply = await bob.session.encryptDirect('alice', 'hello alice');
  assert.equal(await alice.session.decryptDirect('bob', reply), 'hello alice');
  // The server cannot move a ciphertext into another conversation.
  const again = await alice.session.encryptDirect('bob', 'for bob only');
  await assert.rejects(() => bob.session.decryptDirect('carol', again), /different conversation/);
  // Replaying an already-delivered ciphertext is rejected.
  await assert.rejects(() => bob.session.decryptDirect('alice', first));
});

test('a message from an unverified sender stays sealed until the user verifies', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  const aSees = await alice.session.describeContact('bob');
  await alice.session.verifyContact('bob', aSees.fingerprint!);
  const message = await alice.session.encryptDirect('bob', 'are you there?');
  await assert.rejects(() => bob.session.decryptDirect('alice', message), /Verify alice/);
  assert.ok(bob.session.hasPendingWelcome('alice'));
  const bSees = await bob.session.describeContact('alice');
  assert.equal(bSees.safetyCode, aSees.safetyCode);
  await bob.session.verifyContact('alice', bSees.fingerprint!);
  assert.equal(await bob.session.decryptDirect('alice', message), 'are you there?');
});

test('a server-substituted identity key or device list is rejected', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  await verifyEachOther(alice.session, bob.session);
  assert.equal(await bob.session.decryptDirect('alice', await alice.session.encryptDirect('bob', 'baseline')), 'baseline');

  // The server invents a new "bob" identity with a device it controls.
  const mallory = await newDevice(newServer(), 'bob');
  const malloryKeys = await deriveAccountKeys(parseRecoveryKey((await mallory.session.snapshot()).unsavedRecoveryKey!));
  const forgedManifest: DeviceManifest = {
    v: 1, account: 'bob', account_key: malloryKeys.publicKey, version: 99,
    devices: [{ id: mallory.session.device.identity.deviceId, fingerprint: mallory.session.device.localFingerprint, added_at: 1 }],
    revoked: [], updated_at: 1,
  };
  const forged = await signManifest(malloryKeys, forgedManifest);
  server.tamper.manifestFor = account => (account === 'bob' ? forged : undefined);
  await alice.session.devicesChanged('bob');
  const attempt = alice.session.encryptDirect('bob', 'must not reach mallory');
  await new Promise(resolve => setTimeout(resolve, 50));
  const view = (await alice.session.snapshot()).contacts.find(contact => contact.account === 'bob');
  assert.equal(view?.state, 'changed', 'the UI must flag the key change');
  alice.session.declineVerification('bob');
  await assert.rejects(attempt, /not verified/);

  // The server adds an unsigned device to bob's genuine list.
  const genuine = server.directory.getManifest('bob')!;
  const padded = JSON.parse(genuine.manifest) as DeviceManifest;
  padded.devices.push({ id: 'attacker-device-1', fingerprint: 'ee'.repeat(32), added_at: 2 });
  padded.version += 1;
  server.tamper.manifestFor = account => (account === 'bob' ? { manifest: JSON.stringify(padded), signature: genuine.signature } : undefined);
  await alice.session.devicesChanged('bob');
  await assert.rejects(() => alice.session.encryptDirect('bob', 'still protected'), /signature is invalid/);
});

test('a second device needs the recovery key, then shares conversations and restored history', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  const recoveryKey = (await alice.session.snapshot()).unsavedRecoveryKey!;
  await verifyEachOther(alice.session, bob.session);

  const earlier = await bob.session.encryptDirect('alice', 'sent before the phone existed');
  const earlierText = await alice.session.decryptDirect('bob', earlier);
  await alice.store.cacheHistoryEntry({ id: 'm1', msg_id: 'm1', type: 'direct', from: 'bob', to: 'alice', content: earlierText, timestamp: 100 });
  await alice.store.storeAttachmentSecret('att-1', { version: 1, key: 'k', iv: 'i', filename: 'plan.pdf', mime_type: 'application/pdf', category: 'documents', size_bytes: 5 });
  assert.equal(await alice.session.backupNow(), 1);
  const storedBackup = server.directory.getBackups('alice')[0].blob;
  assert.ok(!atob(storedBackup).includes('sent before the phone existed'), 'server-side backup must be ciphertext');

  const phone = await newDevice(server, 'alice');
  assert.equal((await phone.session.snapshot()).status, 'needs_link');
  await assert.rejects(() => phone.session.encryptDirect('bob', 'x'), /not linked/);
  await assert.rejects(() => phone.session.linkWithRecoveryKey(formatRecoveryKey(generateRecoveryKey())), /does not belong/);
  // The phone cannot read the old conversation before it is linked.
  await assert.rejects(() => phone.session.decryptDirect('bob', earlier));

  const linked = await phone.session.linkWithRecoveryKey(recoveryKey);
  assert.equal(linked.restoredMessages, 1);
  assert.equal((await phone.session.snapshot()).status, 'ready');
  assert.equal((await phone.store.getCachedHistory(['m1'])).get('m1')?.content, 'sent before the phone existed');
  assert.equal((await phone.store.getAttachmentSecret('att-1'))?.filename, 'plan.pdf');
  // Alice's verification of bob carried over inside the encrypted backup.
  assert.equal((await phone.session.describeContact('bob')).state, 'verified');

  // Bob's next message reaches both of alice's devices without bob verifying anything new.
  await bob.session.devicesChanged('alice');
  const fanout = await bob.session.encryptDirect('alice', 'to both devices');
  assert.equal(await alice.session.decryptDirect('bob', fanout), 'to both devices');
  assert.equal(await phone.session.decryptDirect('bob', fanout), 'to both devices');
  // A message sent from the phone is readable by bob and by alice's laptop.
  await alice.session.devicesChanged('alice');
  const fromPhone = await phone.session.encryptDirect('bob', 'typed on the phone');
  assert.equal(await bob.session.decryptDirect('alice', fromPhone), 'typed on the phone');
  assert.equal(await alice.session.decryptDirect('bob', fromPhone), 'typed on the phone');
});

test('a revoked device cannot read later messages and locks itself', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  const recoveryKey = (await alice.session.snapshot()).unsavedRecoveryKey!;
  await verifyEachOther(alice.session, bob.session);
  await alice.session.backupNow();
  const phone = await newDevice(server, 'alice');
  await phone.session.linkWithRecoveryKey(recoveryKey);
  await bob.session.devicesChanged('alice');
  await alice.session.devicesChanged('alice');
  const before = await bob.session.encryptDirect('alice', 'before revocation');
  assert.equal(await phone.session.decryptDirect('bob', before), 'before revocation');
  assert.equal(await alice.session.decryptDirect('bob', before), 'before revocation');

  await assert.rejects(() => alice.session.revokeDevice(phone.session.device.identity.deviceId, formatRecoveryKey(generateRecoveryKey())), /does not belong/);
  await alice.session.revokeDevice(phone.session.device.identity.deviceId, recoveryKey);
  await bob.session.devicesChanged('alice');

  const after = await bob.session.encryptDirect('alice', 'after revocation');
  assert.equal(await alice.session.decryptDirect('bob', after), 'after revocation');
  // The phone still holds its old keys but the new group never included it.
  await assert.rejects(() => phone.session.decryptDirect('bob', after));
  // A stolen, revoked phone that keeps using the old group is ignored by bob.
  const sneaky = await phone.session.encryptDirect('bob', 'from a revoked device');
  await assert.rejects(() => bob.session.decryptDirect('alice', sneaky), /does not hold the keys/);
  await phone.session.devicesChanged('alice');
  assert.equal((await phone.session.snapshot()).status, 'revoked');
  await assert.rejects(() => phone.session.encryptDirect('bob', 'x'), /removed from your account/);
  // The directory no longer hands out key packages for the revoked phone.
  assert.equal(server.directory.claimKeyPackages('alice', 'bob').length, 1);
});

test('resetting a lost identity is visible to contacts as a key change', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const bob = await newDevice(server, 'bob');
  await verifyEachOther(alice.session, bob.session);
  await alice.session.resetIdentity();
  await bob.session.devicesChanged('alice');
  assert.equal((await bob.session.describeContact('alice')).state, 'changed');
  const attempt = bob.session.encryptDirect('alice', 'x');
  await new Promise(resolve => setTimeout(resolve, 50));
  bob.session.declineVerification('alice');
  await assert.rejects(attempt, /not verified/);
  await verifyEachOther(alice.session, bob.session);
  assert.equal(await alice.session.decryptDirect('bob', await bob.session.encryptDirect('alice', 'trusted again')), 'trusted again');
});

test('the directory refuses stale, foreign, and wrongly signed device lists', async () => {
  const server = newServer();
  const alice = await newDevice(server, 'alice');
  const current = server.directory.getManifest('alice')!;
  assert.throws(() => server.directory.putManifest('alice', current, false), /newer device manifest/);
  assert.throws(() => server.directory.putManifest('bob', current, false), /another account/);
  const strangerKeys = await deriveAccountKeys(generateRecoveryKey());
  const takeover = await signManifest(strangerKeys, {
    v: 1, account: 'alice', account_key: strangerKeys.publicKey, version: 5,
    devices: [{ id: 'stranger-device', fingerprint: 'aa'.repeat(32), added_at: 1 }], revoked: [], updated_at: 1,
  });
  assert.throws(() => server.directory.putManifest('alice', takeover, false), /different account key/);
  assert.throws(() => server.directory.postMailbox('alice', 'unknown-device-1', 'bob', 'x'), /not an active device/);
  assert.equal(await deriveSafetyCode('11'.repeat(32), 'ab'.repeat(32)), await deriveSafetyCode('ab'.repeat(32), '11'.repeat(32)));
  assert.equal((await alice.session.snapshot()).devices.length, 1);
});
