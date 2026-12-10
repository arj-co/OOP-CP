/**
 * Account identity, recovery key, and signed device list.
 *
 * One 32-byte recovery key per user is the root of everything that must
 * survive a lost browser:
 *
 *   recovery key ──HKDF──▶ account signing key (Ed25519)  signs the device list
 *                └─HKDF──▶ backup key (AES-256-GCM)       encrypts history backups
 *
 * Contacts verify the account signing key once (safety code). After that they
 * accept exactly the devices that key has signed, so linking or revoking a
 * device needs the recovery key and nothing from the server.
 */

const encoder = new TextEncoder();
const KDF_SALT = encoder.encode('ChatDesk E2EE v1');
const ED25519_PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const BASE32 = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789'; // no I, L, O, U: easier to copy by hand
export const MAX_DEVICES = 8;

export interface ManifestDevice {
  id: string;
  fingerprint: string;
  added_at: number;
}

export interface DeviceManifest {
  v: 1;
  account: string;
  /** Base64 raw Ed25519 public key of the account. */
  account_key: string;
  /** Strictly increasing; a lower number than one already seen is a rollback. */
  version: number;
  devices: ManifestDevice[];
  revoked: ManifestDevice[];
  updated_at: number;
}

export interface SignedManifest {
  manifest: string;
  signature: string;
}

export interface AccountKeys {
  /** Base64 raw Ed25519 public key. */
  publicKey: string;
  /** SHA-256 of the public key, hex. This is what people compare. */
  fingerprint: string;
  sign(data: Uint8Array): Promise<Uint8Array>;
  /** Raw AES-256 key for encrypted backups. */
  backupKey: Uint8Array;
}

function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function generateRecoveryKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** Shows a recovery key as 13 groups of four characters. */
export function formatRecoveryKey(key: Uint8Array): string {
  if (key.byteLength !== 32) throw new Error('A recovery key is 32 bytes');
  let bits = 0;
  let value = 0;
  let text = '';
  for (const byte of key) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      text += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) text += BASE32[(value << (5 - bits)) & 31];
  return text.match(/.{1,4}/g)!.join('-');
}

export function parseRecoveryKey(text: string): Uint8Array {
  const cleaned = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 52) throw new Error('A recovery key has 52 letters and digits');
  const bytes = new Uint8Array(32);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of cleaned) {
    const digit = BASE32.indexOf(char);
    if (digit < 0) throw new Error(`"${char}" cannot appear in a recovery key`);
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      if (index < 32) bytes[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return bytes;
}

async function derive(recoveryKey: Uint8Array, purpose: string): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey('raw', buffer(recoveryKey), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: buffer(KDF_SALT), info: buffer(encoder.encode(purpose)) },
    material,
    256,
  );
  return new Uint8Array(bits);
}

export async function accountKeyFingerprint(publicKey: string): Promise<string> {
  const raw = fromBase64(publicKey);
  if (raw.byteLength !== 32) throw new Error('Account identity key has the wrong size');
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(raw))));
}

/** Derives the account signing key and the backup key from the recovery key. */
export async function deriveAccountKeys(recoveryKey: Uint8Array): Promise<AccountKeys> {
  if (recoveryKey.byteLength !== 32) throw new Error('A recovery key is 32 bytes');
  const seed = await derive(recoveryKey, 'account-signing-key');
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
  pkcs8.set(ED25519_PKCS8_PREFIX);
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);
  const extractable = await crypto.subtle.importKey('pkcs8', buffer(pkcs8), 'Ed25519', true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', extractable);
  const publicKey = toBase64(fromBase64(jwk.x!.replace(/-/g, '+').replace(/_/g, '/').padEnd(44, '=')));
  const signingKey = await crypto.subtle.importKey('pkcs8', buffer(pkcs8), 'Ed25519', false, ['sign']);
  seed.fill(0);
  pkcs8.fill(0);
  return {
    publicKey,
    fingerprint: await accountKeyFingerprint(publicKey),
    sign: async data => new Uint8Array(await crypto.subtle.sign('Ed25519', signingKey, buffer(data))),
    backupKey: await derive(recoveryKey, 'history-backup-key'),
  };
}

export async function signManifest(keys: AccountKeys, manifest: DeviceManifest): Promise<SignedManifest> {
  if (manifest.account_key !== keys.publicKey) throw new Error('Device list names a different account key');
  const text = JSON.stringify(manifest);
  return { manifest: text, signature: toBase64(await keys.sign(encoder.encode(text))) };
}

function isDevice(value: unknown): value is ManifestDevice {
  const device = value as ManifestDevice;
  return !!device && typeof device === 'object' &&
    typeof device.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(device.id) &&
    typeof device.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(device.fingerprint) &&
    typeof device.added_at === 'number';
}

/**
 * Checks a device list fetched from the (untrusted) server: well-formed, for
 * the expected account, and signed by the key it names. Whether that key is
 * the right one is a separate question answered by the trust store.
 */
export async function verifySignedManifest(signed: SignedManifest, expectedAccount: string): Promise<DeviceManifest> {
  if (!signed || typeof signed.manifest !== 'string' || typeof signed.signature !== 'string') {
    throw new Error('Device list is malformed');
  }
  const manifest = JSON.parse(signed.manifest) as DeviceManifest;
  if (!manifest || manifest.v !== 1 || typeof manifest.account !== 'string' || typeof manifest.account_key !== 'string' ||
      !Number.isSafeInteger(manifest.version) || manifest.version < 1 ||
      !Array.isArray(manifest.devices) || !Array.isArray(manifest.revoked) ||
      !manifest.devices.every(isDevice) || !manifest.revoked.every(isDevice) || manifest.devices.length > MAX_DEVICES) {
    throw new Error('Device list has invalid fields');
  }
  if (manifest.account.toLowerCase() !== expectedAccount.toLowerCase()) {
    throw new Error('Device list belongs to a different account');
  }
  const revoked = new Set(manifest.revoked.map(device => device.id));
  if (manifest.devices.some(device => revoked.has(device.id))) throw new Error('Device list keeps a revoked device active');
  const publicKey = await crypto.subtle.importKey('raw', buffer(fromBase64(manifest.account_key)), 'Ed25519', false, ['verify']);
  const valid = await crypto.subtle.verify('Ed25519', publicKey, buffer(fromBase64(signed.signature)), buffer(encoder.encode(signed.manifest)));
  if (!valid) throw new Error('Device list signature is invalid');
  return manifest;
}

/** A short code two people compare; it is the same on both sides. */
export async function deriveSafetyCode(firstFingerprint: string, secondFingerprint: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(firstFingerprint) || !/^[0-9a-f]{64}$/.test(secondFingerprint)) {
    throw new Error('Fingerprints must be SHA-256 values');
  }
  const pair = [firstFingerprint, secondFingerprint].sort().join(':');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(encoder.encode(`ChatDesk safety code v1:${pair}`))));
  // Six groups of five digits (about 100 bits), like other messengers.
  const groups: string[] = [];
  for (let index = 0; index < 6; index++) {
    const number = ((digest[index * 5] << 24 >>> 0) + (digest[index * 5 + 1] << 16) + (digest[index * 5 + 2] << 8) + digest[index * 5 + 3]) % 100000;
    groups.push(number.toString().padStart(5, '0'));
  }
  return groups.join(' ');
}

/** Encrypts a backup with the recovery-derived key. Output: base64(iv || ciphertext). */
export async function encryptBackup(backupKey: Uint8Array, account: string, plaintext: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', buffer(backupKey), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(encoder.encode(`chatdesk-backup-v1:${account.toLowerCase()}`)) },
    key,
    buffer(encoder.encode(plaintext)),
  ));
  const joined = new Uint8Array(iv.length + ciphertext.length);
  joined.set(iv);
  joined.set(ciphertext, iv.length);
  return toBase64(joined);
}

export async function decryptBackup(backupKey: Uint8Array, account: string, blob: string): Promise<string> {
  const joined = fromBase64(blob);
  if (joined.byteLength < 28) throw new Error('Backup is too short');
  const key = await crypto.subtle.importKey('raw', buffer(backupKey), 'AES-GCM', false, ['decrypt']);
  const clear = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buffer(joined.slice(0, 12)), additionalData: buffer(encoder.encode(`chatdesk-backup-v1:${account.toLowerCase()}`)) },
    key,
    buffer(joined.slice(12)),
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(clear);
}
