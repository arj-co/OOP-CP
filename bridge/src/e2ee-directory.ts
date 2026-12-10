/**
 * Untrusted E2EE directory.
 *
 * The bridge stores four kinds of public or already-encrypted data for the
 * browsers. It never sees a private key or a plaintext message:
 *
 *  - device manifest: the list of an account's devices, signed by that
 *    account's identity key (clients verify the signature, not the bridge);
 *  - key packages:    public one-use MLS packages used to add a device to a group;
 *  - mailbox:         opaque blobs (MLS Welcomes) waiting for an offline device;
 *  - backups:         history backups encrypted with the user's recovery key.
 *
 * The checks here only keep the store tidy and stop one account from
 * overwriting another account's records. Security does not depend on them.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const MAX_DEVICES = 8;
export const MAX_KEY_PACKAGES_PER_DEVICE = 50;
export const MAX_KEY_PACKAGE_CHARS = 8 * 1024;
export const MAX_MAILBOX_ITEMS = 200;
/** One sender may not fill someone else's mailbox on their own. */
export const MAX_MAILBOX_ITEMS_PER_SENDER = 40;
/** Claims of one account's key packages by one caller, per minute. */
export const MAX_CLAIMS_PER_MINUTE = 20;
export const MAX_MAILBOX_PAYLOAD_CHARS = 256 * 1024;
export const MAX_BACKUP_CHARS = 8 * 1024 * 1024;

export interface ManifestDevice {
  id: string;
  fingerprint: string;
  added_at: number;
}

export interface DeviceManifest {
  v: 1;
  account: string;
  account_key: string;
  version: number;
  devices: ManifestDevice[];
  revoked: ManifestDevice[];
  updated_at: number;
}

export interface SignedManifest {
  manifest: string;
  signature: string;
}

export interface MailboxItem {
  id: string;
  from: string;
  payload: string;
  posted_at: number;
}

interface AccountRecord {
  signed?: SignedManifest;
  keyPackages: Record<string, string[]>;
  fallbackPackages: Record<string, string>;
  mailbox: Record<string, MailboxItem[]>;
}

export class DirectoryError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEVICE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

export function normalizeAccount(account: string): string {
  return account.toLowerCase();
}

function isDevice(value: unknown): value is ManifestDevice {
  if (!value || typeof value !== 'object') return false;
  const device = value as ManifestDevice;
  return typeof device.id === 'string' && DEVICE_ID_PATTERN.test(device.id) &&
    typeof device.fingerprint === 'string' && FINGERPRINT_PATTERN.test(device.fingerprint) &&
    typeof device.added_at === 'number' && Number.isFinite(device.added_at);
}

/** Parses a signed manifest and checks its signature against the key it names. */
export function verifySignedManifest(signed: SignedManifest): DeviceManifest {
  if (typeof signed.manifest !== 'string' || typeof signed.signature !== 'string' || signed.manifest.length > 32 * 1024) {
    throw new DirectoryError(400, 'ERR_E2EE_MANIFEST', 'Device manifest is malformed');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(signed.manifest);
  } catch {
    throw new DirectoryError(400, 'ERR_E2EE_MANIFEST', 'Device manifest is not valid JSON');
  }
  const manifest = parsed as DeviceManifest;
  if (!manifest || typeof manifest !== 'object' || manifest.v !== 1 ||
      typeof manifest.account !== 'string' || typeof manifest.account_key !== 'string' ||
      !Number.isSafeInteger(manifest.version) || manifest.version < 1 ||
      !Array.isArray(manifest.devices) || !Array.isArray(manifest.revoked) ||
      !manifest.devices.every(isDevice) || !manifest.revoked.every(isDevice) ||
      manifest.devices.length > MAX_DEVICES || manifest.revoked.length > 64) {
    throw new DirectoryError(400, 'ERR_E2EE_MANIFEST', 'Device manifest has invalid fields');
  }
  const rawKey = Buffer.from(manifest.account_key, 'base64');
  const signature = Buffer.from(signed.signature, 'base64');
  if (rawKey.length !== 32 || signature.length !== 64) {
    throw new DirectoryError(400, 'ERR_E2EE_MANIFEST', 'Device manifest key or signature has the wrong size');
  }
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]), format: 'der', type: 'spki' });
  if (!crypto.verify(null, Buffer.from(signed.manifest, 'utf8'), publicKey, signature)) {
    throw new DirectoryError(400, 'ERR_E2EE_MANIFEST', 'Device manifest signature is invalid');
  }
  return manifest;
}

export class E2eeDirectory {
  private readonly accounts = new Map<string, AccountRecord>();
  private readonly recentClaims = new Map<string, number[]>();

  constructor(private readonly storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  }

  private fileFor(account: string, suffix: string): string {
    const name = Buffer.from(normalizeAccount(account), 'utf8').toString('hex');
    return path.join(this.storageDir, `${name}${suffix}`);
  }

  private load(account: string): AccountRecord {
    const key = normalizeAccount(account);
    let record = this.accounts.get(key);
    if (record) return record;
    record = { keyPackages: {}, fallbackPackages: {}, mailbox: {} };
    try {
      const stored = JSON.parse(fs.readFileSync(this.fileFor(key, '.json'), 'utf8')) as Partial<AccountRecord>;
      record = {
        signed: stored.signed,
        keyPackages: stored.keyPackages ?? {},
        fallbackPackages: stored.fallbackPackages ?? {},
        mailbox: stored.mailbox ?? {},
      };
    } catch {
      // No record yet.
    }
    this.accounts.set(key, record);
    return record;
  }

  private save(account: string): void {
    const key = normalizeAccount(account);
    const target = this.fileFor(key, '.json');
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.load(key)), { mode: 0o600 });
    fs.renameSync(temporary, target);
  }

  private activeDevices(account: string): ManifestDevice[] {
    const signed = this.load(account).signed;
    return signed ? (JSON.parse(signed.manifest) as DeviceManifest).devices : [];
  }

  private requireActiveDevice(account: string, deviceId: string): void {
    if (!this.activeDevices(account).some(device => device.id === deviceId)) {
      throw new DirectoryError(404, 'ERR_E2EE_DEVICE', 'That device is not an active device of the account');
    }
  }

  getManifest(account: string): SignedManifest | null {
    return this.load(account).signed ?? null;
  }

  /**
   * Stores a newer manifest. An update must be signed by the same account key
   * unless the signed-in owner explicitly resets the identity; contacts then
   * see a key change and have to verify again.
   */
  putManifest(account: string, signed: SignedManifest, reset: boolean): DeviceManifest {
    const manifest = verifySignedManifest(signed);
    if (normalizeAccount(manifest.account) !== normalizeAccount(account)) {
      throw new DirectoryError(403, 'ERR_E2EE_MANIFEST', 'Device manifest belongs to another account');
    }
    const record = this.load(account);
    if (record.signed) {
      const current = JSON.parse(record.signed.manifest) as DeviceManifest;
      if (manifest.version <= current.version) {
        throw new DirectoryError(409, 'ERR_E2EE_MANIFEST_STALE', 'A newer device manifest is already stored');
      }
      if (manifest.account_key !== current.account_key && !reset) {
        throw new DirectoryError(409, 'ERR_E2EE_MANIFEST_KEY', 'Device manifest is signed by a different account key');
      }
    }
    record.signed = { manifest: signed.manifest, signature: signed.signature };
    const active = new Set(manifest.devices.map(device => device.id));
    for (const store of [record.keyPackages, record.fallbackPackages, record.mailbox] as Array<Record<string, unknown>>) {
      for (const deviceId of Object.keys(store)) {
        if (!active.has(deviceId)) delete store[deviceId];
      }
    }
    this.save(account);
    return manifest;
  }

  putKeyPackages(account: string, deviceId: string, packages: string[], fallback: string | undefined): number {
    this.requireActiveDevice(account, deviceId);
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_PACKAGE_CHARS;
    if (!packages.every(valid) || (fallback !== undefined && !valid(fallback))) {
      throw new DirectoryError(400, 'ERR_E2EE_KEY_PACKAGE', 'Key packages must be non-empty base64 strings');
    }
    const record = this.load(account);
    const pool = record.keyPackages[deviceId] ?? [];
    for (const item of packages) {
      if (pool.length >= MAX_KEY_PACKAGES_PER_DEVICE) break;
      if (!pool.includes(item)) pool.push(item);
    }
    record.keyPackages[deviceId] = pool;
    if (fallback !== undefined) record.fallbackPackages[deviceId] = fallback;
    this.save(account);
    return pool.length;
  }

  /** Hands out one key package per active device; the last-resort package is reused when the pool is empty. */
  claimKeyPackages(account: string, caller: string): Array<{ device_id: string; package: string; one_use: boolean }> {
    // Stops one signed-in user from draining another account's one-use packages.
    const key = `${normalizeAccount(caller)}\u0000${normalizeAccount(account)}`;
    const now = Date.now();
    const recent = (this.recentClaims.get(key) ?? []).filter(time => now - time < 60_000);
    if (recent.length >= MAX_CLAIMS_PER_MINUTE) {
      throw new DirectoryError(429, 'ERR_E2EE_RATE_LIMIT', 'Too many key requests for that account; try again shortly');
    }
    recent.push(now);
    this.recentClaims.set(key, recent);
    const record = this.load(account);
    const claimed: Array<{ device_id: string; package: string; one_use: boolean }> = [];
    for (const device of this.activeDevices(account)) {
      const oneUse = record.keyPackages[device.id]?.shift();
      const selected = oneUse ?? record.fallbackPackages[device.id];
      if (selected) claimed.push({ device_id: device.id, package: selected, one_use: oneUse !== undefined });
    }
    if (claimed.some(item => item.one_use)) this.save(account);
    return claimed;
  }

  keyPackageCount(account: string, deviceId: string): number {
    return this.load(account).keyPackages[deviceId]?.length ?? 0;
  }

  postMailbox(toAccount: string, toDevice: string, from: string, payload: string): void {
    this.requireActiveDevice(toAccount, toDevice);
    if (typeof payload !== 'string' || payload.length === 0 || payload.length > MAX_MAILBOX_PAYLOAD_CHARS) {
      throw new DirectoryError(400, 'ERR_E2EE_MAILBOX', 'Mailbox payload is empty or too large');
    }
    const record = this.load(toAccount);
    const queue = record.mailbox[toDevice] ?? [];
    if (queue.length >= MAX_MAILBOX_ITEMS) {
      throw new DirectoryError(429, 'ERR_E2EE_MAILBOX_FULL', 'That device has too many undelivered items');
    }
    if (queue.filter(item => item.from === from).length >= MAX_MAILBOX_ITEMS_PER_SENDER) {
      throw new DirectoryError(429, 'ERR_E2EE_MAILBOX_FULL', 'You have too many undelivered items for that device');
    }
    queue.push({ id: crypto.randomUUID(), from, payload, posted_at: Math.floor(Date.now() / 1000) });
    record.mailbox[toDevice] = queue;
    this.save(toAccount);
  }

  drainMailbox(account: string, deviceId: string): MailboxItem[] {
    const record = this.load(account);
    const items = record.mailbox[deviceId] ?? [];
    if (items.length > 0) {
      delete record.mailbox[deviceId];
      this.save(account);
    }
    return items;
  }

  putBackup(account: string, deviceId: string, blob: string): void {
    this.requireActiveDevice(account, deviceId);
    if (typeof blob !== 'string' || blob.length === 0 || blob.length > MAX_BACKUP_CHARS) {
      throw new DirectoryError(400, 'ERR_E2EE_BACKUP', 'Backup is empty or too large');
    }
    const target = this.fileFor(account, `.backup.${deviceId}`);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, blob, { mode: 0o600 });
    fs.renameSync(temporary, target);
  }

  /** Returns every stored backup of the account, including those of revoked or lost devices. */
  getBackups(account: string): Array<{ device_id: string; blob: string }> {
    const prefix = path.basename(this.fileFor(account, '.backup.'));
    const backups: Array<{ device_id: string; blob: string }> = [];
    for (const name of fs.readdirSync(this.storageDir)) {
      if (!name.startsWith(prefix) || name.endsWith('.tmp')) continue;
      const deviceId = name.slice(prefix.length);
      if (!DEVICE_ID_PATTERN.test(deviceId)) continue;
      backups.push({ device_id: deviceId, blob: fs.readFileSync(path.join(this.storageDir, name), 'utf8') });
    }
    return backups;
  }
}
