/**
 * e2ee-directory.unit.test.ts - the untrusted key directory keeps accounts apart and bounded.
 */
import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DirectoryError, E2eeDirectory, MAX_CLAIMS_PER_MINUTE, MAX_MAILBOX_ITEMS_PER_SENDER,
  type DeviceManifest, type SignedManifest,
} from '../src/e2ee-directory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ee-dir-'));
const directory = new E2eeDirectory(dir);
const DEVICE = 'device-aaaa-0001';
const OTHER = 'device-bbbb-0002';

function account(name: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const sign = (version: number, devices: string[], as = name): SignedManifest => {
    const manifest: DeviceManifest = {
      v: 1, account: as, account_key: rawKey, version,
      devices: devices.map(id => ({ id, fingerprint: 'ab'.repeat(32), added_at: 1 })), revoked: [], updated_at: 1,
    };
    const text = JSON.stringify(manifest);
    return { manifest: text, signature: crypto.sign(null, Buffer.from(text), privateKey).toString('base64') };
  };
  return { sign };
}

function rejects(work: () => unknown, code: string, label: string): void {
  try { work(); } catch (error) {
    assert.ok(error instanceof DirectoryError, `${label}: wrong error type ${String(error)}`);
    assert.strictEqual(error.code, code, label);
    console.log(`[Passed] ${label}`);
    return;
  }
  assert.fail(`${label}: expected ${code}`);
}

const alice = account('alice');
const mallory = account('mallory');
directory.putManifest('alice', alice.sign(1, [DEVICE]), false);
directory.putManifest('mallory', mallory.sign(1, [OTHER]), false);
console.log('[Passed] accounts publish their own signed device lists');

rejects(() => directory.putManifest('mallory', alice.sign(2, [DEVICE, OTHER]), false), 'ERR_E2EE_MANIFEST',
  'a user cannot store a device list for another account');
rejects(() => directory.putManifest('alice', mallory.sign(2, [OTHER], 'alice'), false), 'ERR_E2EE_MANIFEST_KEY',
  'a device list signed by a different key is refused without an explicit reset');
rejects(() => directory.putManifest('alice', alice.sign(1, [DEVICE]), false), 'ERR_E2EE_MANIFEST_STALE',
  'an old device list cannot be replayed over a newer one');
const forged = alice.sign(2, [DEVICE]);
rejects(() => directory.putManifest('alice', { ...forged, manifest: forged.manifest.replace(DEVICE, OTHER) }, false), 'ERR_E2EE_MANIFEST',
  'a device list edited after signing is refused');
rejects(() => directory.putKeyPackages('mallory', DEVICE, ['cGtn'], undefined), 'ERR_E2EE_DEVICE',
  'a user cannot publish key packages for a device that is not on their own list');
rejects(() => directory.putBackup('mallory', DEVICE, 'blob'), 'ERR_E2EE_DEVICE',
  'a user cannot store a backup under a device that is not theirs');

directory.putKeyPackages('alice', DEVICE, ['one', 'two'], 'last-resort');
assert.deepStrictEqual(directory.claimKeyPackages('alice', 'bob').map(item => item.package), ['one']);
assert.deepStrictEqual(directory.claimKeyPackages('alice', 'bob').map(item => item.package), ['two']);
const last = directory.claimKeyPackages('alice', 'bob');
assert.deepStrictEqual(last.map(item => [item.package, item.one_use]), [['last-resort', false]]);
console.log('[Passed] one-use key packages are handed out once, then the last-resort package');

for (let i = 3; i < MAX_CLAIMS_PER_MINUTE; i++) directory.claimKeyPackages('alice', 'bob');
rejects(() => directory.claimKeyPackages('alice', 'bob'), 'ERR_E2EE_RATE_LIMIT', 'one caller cannot keep draining another account\'s key packages');
assert.strictEqual(directory.claimKeyPackages('alice', 'carol').length, 1);
console.log('[Passed] the claim limit is per caller, so other users are unaffected');

for (let i = 0; i < MAX_MAILBOX_ITEMS_PER_SENDER; i++) directory.postMailbox('alice', DEVICE, 'mallory', 'x');
rejects(() => directory.postMailbox('alice', DEVICE, 'mallory', 'x'), 'ERR_E2EE_MAILBOX_FULL', 'one sender cannot fill another user\'s mailbox');
directory.postMailbox('alice', DEVICE, 'bob', 'welcome');
assert.strictEqual(directory.drainMailbox('mallory', DEVICE).length, 0);
console.log('[Passed] a user cannot drain another account\'s mailbox');
const drained = directory.drainMailbox('alice', DEVICE);
assert.strictEqual(drained.length, MAX_MAILBOX_ITEMS_PER_SENDER + 1);
assert.strictEqual(drained.at(-1)?.from, 'bob');
assert.strictEqual(directory.drainMailbox('alice', DEVICE).length, 0);
console.log('[Passed] the owner drains the mailbox once; the sender name is set by the server');

directory.putBackup('alice', DEVICE, 'ciphertext');
assert.strictEqual(directory.getBackups('mallory').length, 0);
assert.strictEqual(directory.getBackups('alice')[0].blob, 'ciphertext');
console.log('[Passed] encrypted backups are only returned to their own account');

fs.rmSync(dir, { recursive: true, force: true });
console.log('ALL E2EE DIRECTORY TESTS PASSED');
