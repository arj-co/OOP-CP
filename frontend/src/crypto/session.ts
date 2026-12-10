/**
 * E2EE session: ties one browser's MLS device to the user's account identity.
 *
 * Read this file top to bottom to follow the whole design:
 *
 *  1. start()            Is this browser a known device of the account?
 *  2. link / revoke      The recovery key signs devices in and out.
 *  3. contacts           An account is trusted after a safety-code comparison;
 *                        its signed devices are then trusted automatically.
 *  4. direct messages    One MLS group per conversation holding every device
 *                        of both people. When the device list changes, the
 *                        next sender builds a fresh group (no in-place edits,
 *                        so two devices can never fork the group state).
 *  5. backup             Decrypted history is re-encrypted with the recovery
 *                        key and stored on the server for new devices.
 *
 * The server only ever stores public keys, signatures, and ciphertext.
 */
import {
  accountKeyFingerprint,
  decryptBackup,
  deriveAccountKeys,
  deriveSafetyCode,
  encryptBackup,
  formatRecoveryKey,
  fromBase64,
  generateRecoveryKey,
  MAX_DEVICES,
  parseRecoveryKey,
  signManifest,
  toBase64,
  verifySignedManifest,
  type AccountKeys,
  type DeviceManifest,
  type ManifestDevice,
} from './account';
import type { EncryptedAttachmentDescriptor } from './attachments';
import type { E2eeDirectoryClient, MailboxItem } from './directory';
import { peekMlsGroupId } from './mls';
import type { LocalMlsDevice } from './vault';
import type { HistoryEntry } from '../types';

const KEY_PACKAGE_POOL = 'pool';
const KEY_PACKAGE_TARGET = 12;
const MANIFEST_CACHE_MS = 20_000;
const BACKUP_HISTORY_LIMIT = 3000;

export type SessionStatus =
  /** Keys are loaded and this device is signed into the account. */
  | 'ready'
  /** The account has other devices; this one needs the recovery key. */
  | 'needs_link'
  /** The account owner removed this device. */
  | 'revoked'
  /** The server shows an account key this device has never trusted. */
  | 'identity_changed';

export interface ContactRecord {
  accountKey: string;
  fingerprint: string;
  verifiedAt: number;
  /** Highest device-list version seen; a lower one is a rollback attempt. */
  version: number;
}

interface DirectGroupRecord {
  peer: string;
  /** "account\0device" of every member, sorted. */
  roster: string[];
  createdAt: number;
}

interface PendingWelcome {
  from: string;
  payload: string;
}

interface SessionMeta {
  v: 1;
  ownAccountKey?: string;
  ownVersion: number;
  backupKey?: string;
  /** Kept only until the user confirms they wrote the recovery key down. */
  unsavedRecoveryKey?: string;
  contacts: Record<string, ContactRecord>;
  directGroups: Record<string, DirectGroupRecord>;
  pendingWelcomes: Record<string, PendingWelcome[]>;
}

export interface ContactView {
  account: string;
  state: 'verified' | 'unverified' | 'changed' | 'no_keys';
  fingerprint?: string;
  safetyCode?: string;
  deviceCount: number;
}

export interface SessionSnapshot {
  status: SessionStatus;
  account: string;
  deviceId: string;
  deviceFingerprint: string;
  accountFingerprint?: string;
  unsavedRecoveryKey?: string;
  devices: Array<ManifestDevice & { current: boolean }>;
  revoked: ManifestDevice[];
  contacts: ContactView[];
  /** Accounts waiting for the user to compare a safety code. */
  verificationRequests: string[];
}

/** Thrown when an action needs a contact the user has not verified yet. */
export class VerificationRequiredError extends Error {
  readonly account: string;
  constructor(account: string, reason: string) {
    super(reason);
    this.account = account;
  }
}

function emptyMeta(): SessionMeta {
  return { v: 1, ownVersion: 0, contacts: {}, directGroups: {}, pendingWelcomes: {} };
}

function memberKey(account: string, deviceId: string): string {
  return `${account}\u0000${deviceId}`;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export class E2eeSession {
  private status: SessionStatus = 'needs_link';
  private meta: SessionMeta = emptyMeta();
  private ownManifest: DeviceManifest | null = null;
  private readonly manifestCache = new Map<string, { manifest: DeviceManifest | null; at: number }>();
  private readonly verificationWaiters = new Map<string, Array<{ resolve: () => void; reject: (error: Error) => void }>>();
  private readonly verificationRequests = new Set<string>();
  private readonly contactViews = new Map<string, ContactView>();
  private backupTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  readonly account: string;
  private readonly local: LocalMlsDevice;
  private readonly directory: E2eeDirectoryClient;
  private readonly onChange: () => void;

  constructor(account: string, local: LocalMlsDevice, directory: E2eeDirectoryClient, onChange: () => void = () => undefined) {
    this.account = account.toLocaleLowerCase('en-US');
    this.local = local;
    this.directory = directory;
    this.onChange = onChange;
  }

  get device() { return this.local.device; }
  get store() { return this.local; }
  get ready(): boolean { return this.status === 'ready'; }

  /** Runs state-changing work one at a time so MLS state is never updated concurrently. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async saveMeta(): Promise<void> {
    await this.local.saveMeta(this.meta);
  }

  private requireReady(): void {
    if (this.status === 'ready') return;
    const reasons: Record<SessionStatus, string> = {
      ready: '',
      needs_link: 'This browser is not linked to your account yet. Enter your recovery key in the Security panel.',
      revoked: 'This device was removed from your account. Link it again with your recovery key to use encrypted chat.',
      identity_changed: 'Your account identity key on the server is not the one this device trusts. Open the Security panel.',
    };
    throw new Error(reasons[this.status]);
  }

  // ── 1. Start-up ─────────────────────────────────────────────────────

  async start(): Promise<SessionStatus> {
    return this.serial(async () => {
      this.meta = { ...emptyMeta(), ...(await this.local.loadMeta<SessionMeta>()) };
      const signed = await this.directory.getManifest(this.account);
      if (!signed) {
        if (this.meta.ownAccountKey) {
          // The server "forgot" a device list this browser already trusted.
          this.status = 'identity_changed';
        } else {
          await this.createAccountIdentity(1, false);
        }
      } else {
        const manifest = await verifySignedManifest(signed, this.account);
        this.ownManifest = manifest;
        this.status = this.classify(manifest);
        if (this.status === 'ready') {
          this.meta.ownVersion = manifest.version;
          await this.saveMeta();
        }
      }
      if (this.status === 'ready') await this.afterReady();
      this.onChange();
      return this.status;
    });
  }

  private classify(manifest: DeviceManifest): SessionStatus {
    const self = this.device.identity.deviceId;
    if (this.meta.ownAccountKey && manifest.account_key !== this.meta.ownAccountKey) return 'identity_changed';
    if (this.meta.ownAccountKey && manifest.version < this.meta.ownVersion) return 'identity_changed';
    if (manifest.revoked.some(device => device.id === self)) return 'revoked';
    const listed = manifest.devices.find(device => device.id === self);
    if (!listed || !this.meta.ownAccountKey) return 'needs_link';
    if (listed.fingerprint !== this.device.localFingerprint) return 'identity_changed';
    return 'ready';
  }

  /** First device of an account (or a deliberate reset): make a recovery key and sign a device list. */
  private async createAccountIdentity(version: number, reset: boolean): Promise<void> {
    const recoveryKey = generateRecoveryKey();
    const keys = await deriveAccountKeys(recoveryKey);
    const now = Math.floor(Date.now() / 1000);
    const manifest: DeviceManifest = {
      v: 1, account: this.account, account_key: keys.publicKey, version,
      devices: [{ id: this.device.identity.deviceId, fingerprint: this.device.localFingerprint, added_at: now }],
      revoked: [], updated_at: now,
    };
    await this.directory.putManifest(await signManifest(keys, manifest), reset);
    this.ownManifest = manifest;
    this.meta.ownAccountKey = keys.publicKey;
    this.meta.ownVersion = version;
    this.meta.backupKey = toBase64(keys.backupKey);
    this.meta.unsavedRecoveryKey = formatRecoveryKey(recoveryKey);
    await this.saveMeta();
    this.status = 'ready';
  }

  private async afterReady(): Promise<void> {
    this.applyOwnDevicePins();
    await this.publishKeyPackages();
    await this.drainMailboxLocked();
  }

  private applyOwnDevicePins(): void {
    if (!this.ownManifest) return;
    for (const device of this.ownManifest.devices) {
      this.device.pinDevice({ account: this.account, deviceId: device.id }, device.fingerprint);
    }
    for (const device of this.ownManifest.revoked) {
      this.device.unpinDevice({ account: this.account, deviceId: device.id });
    }
  }

  /** Keeps a pool of one-use public key packages on the server so others can start a chat while we are offline. */
  private async publishKeyPackages(): Promise<void> {
    const deviceId = this.device.identity.deviceId;
    // The long-lived package is the last resort when the one-use pool runs dry.
    const available = await this.directory.putKeyPackages(deviceId, [], toBase64(this.device.exportKeyPackage()));
    const fresh: Uint8Array[] = [];
    for (let count = available; count < KEY_PACKAGE_TARGET; count++) {
      fresh.push(await this.device.createKeyPackage(KEY_PACKAGE_POOL));
    }
    if (fresh.length === 0) return;
    // Save the private halves before the public halves become claimable.
    await this.local.persist();
    await this.directory.putKeyPackages(deviceId, fresh.map(toBase64));
  }

  // ── 2. Linking, revoking, resetting ──────────────────────────────────

  /** Links this browser to the account. Only someone holding the recovery key can do this. */
  async linkWithRecoveryKey(recoveryKeyText: string): Promise<{ restoredMessages: number }> {
    return this.serial(async () => {
      const keys = await deriveAccountKeys(parseRecoveryKey(recoveryKeyText));
      const signed = await this.directory.getManifest(this.account);
      if (!signed) throw new Error('This account has no device list to link to');
      const current = await verifySignedManifest(signed, this.account);
      if (current.account_key !== keys.publicKey) throw new Error('That recovery key does not belong to this account');
      const self = this.device.identity.deviceId;
      const others = current.devices.filter(device => device.id !== self);
      if (others.length >= MAX_DEVICES) throw new Error(`An account can have at most ${MAX_DEVICES} devices; remove one first`);
      const now = Math.floor(Date.now() / 1000);
      const manifest: DeviceManifest = {
        ...current,
        version: Math.max(current.version, this.meta.ownVersion) + 1,
        devices: [...others, { id: self, fingerprint: this.device.localFingerprint, added_at: now }],
        revoked: current.revoked.filter(device => device.id !== self),
        updated_at: now,
      };
      await this.directory.putManifest(await signManifest(keys, manifest), false);
      this.ownManifest = manifest;
      this.meta.ownAccountKey = keys.publicKey;
      this.meta.ownVersion = manifest.version;
      this.meta.backupKey = toBase64(keys.backupKey);
      delete this.meta.unsavedRecoveryKey;
      await this.saveMeta();
      this.status = 'ready';
      const restoredMessages = await this.restoreBackups(keys);
      await this.afterReady();
      this.onChange();
      return { restoredMessages };
    });
  }

  /** Removes a device from the account. New conversations keys are never shared with it again. */
  async revokeDevice(deviceId: string, recoveryKeyText: string): Promise<void> {
    return this.serial(async () => {
      this.requireReady();
      const keys = await deriveAccountKeys(parseRecoveryKey(recoveryKeyText));
      const signed = await this.directory.getManifest(this.account);
      if (!signed) throw new Error('This account has no device list');
      const current = await verifySignedManifest(signed, this.account);
      if (current.account_key !== keys.publicKey) throw new Error('That recovery key does not belong to this account');
      const target = current.devices.find(device => device.id === deviceId);
      if (!target) throw new Error('That device is not on the account');
      if (deviceId === this.device.identity.deviceId) throw new Error('Use another device to remove this one');
      const manifest: DeviceManifest = {
        ...current,
        version: current.version + 1,
        devices: current.devices.filter(device => device.id !== deviceId),
        revoked: [...current.revoked, target].slice(-64),
        updated_at: Math.floor(Date.now() / 1000),
      };
      await this.directory.putManifest(await signManifest(keys, manifest), false);
      this.ownManifest = manifest;
      this.meta.ownVersion = manifest.version;
      this.applyOwnDevicePins();
      this.dropGroupsWithInactiveMembers();
      await this.saveMeta();
      await this.local.persist();
      this.onChange();
    });
  }

  /**
   * Last resort when the recovery key is lost: start a new account identity
   * with only this device. Contacts are warned that the key changed and must
   * verify again; old backups become unreadable.
   */
  async resetIdentity(): Promise<void> {
    return this.serial(async () => {
      const signed = await this.directory.getManifest(this.account);
      let version = this.meta.ownVersion + 1;
      if (signed) version = Math.max(version, (await verifySignedManifest(signed, this.account)).version + 1);
      await this.createAccountIdentity(version, true);
      for (const groupId of Object.keys(this.meta.directGroups)) {
        this.device.deleteGroup(groupId);
        delete this.meta.directGroups[groupId];
      }
      await this.saveMeta();
      await this.local.persist();
      await this.afterReady();
      this.onChange();
    });
  }

  async confirmRecoveryKeySaved(): Promise<void> {
    delete this.meta.unsavedRecoveryKey;
    await this.saveMeta();
    this.onChange();
  }

  /** Called when the server hints that some account's device list changed. */
  async devicesChanged(account: string): Promise<void> {
    const key = account.toLocaleLowerCase('en-US');
    this.manifestCache.delete(key);
    if (key !== this.account) {
      if (this.meta.contacts[key]) await this.refreshContactView(key).catch(() => undefined);
      return;
    }
    await this.serial(async () => {
      const signed = await this.directory.getManifest(this.account);
      if (!signed) return;
      const manifest = await verifySignedManifest(signed, this.account);
      const next = this.classify(manifest);
      this.ownManifest = manifest;
      if (next === 'ready') {
        this.meta.ownVersion = manifest.version;
        this.applyOwnDevicePins();
        this.dropGroupsWithInactiveMembers();
        await this.saveMeta();
        await this.local.persist();
      }
      if (this.status === 'ready' || next === 'ready') this.status = next;
      this.onChange();
    });
  }

  // ── 3. Contacts and verification ─────────────────────────────────────

  /** Fetches and signature-checks a contact's device list (cached briefly). */
  private async fetchManifest(account: string, force = false): Promise<DeviceManifest | null> {
    const cached = this.manifestCache.get(account);
    if (!force && cached && Date.now() - cached.at < MANIFEST_CACHE_MS) return cached.manifest;
    const signed = await this.directory.getManifest(account);
    const manifest = signed ? await verifySignedManifest(signed, account) : null;
    this.manifestCache.set(account, { manifest, at: Date.now() });
    return manifest;
  }

  private async ownDevices(force = false): Promise<DeviceManifest> {
    let manifest = await this.fetchManifest(this.account, force);
    // A cached copy can be older than a change this device just signed.
    if (manifest && manifest.version < this.meta.ownVersion) manifest = await this.fetchManifest(this.account, true);
    if (!manifest || manifest.account_key !== this.meta.ownAccountKey || manifest.version < this.meta.ownVersion) {
      throw new Error('Your own device list on the server failed verification');
    }
    if (!manifest.devices.some(device => device.id === this.device.identity.deviceId)) {
      this.status = manifest.revoked.some(device => device.id === this.device.identity.deviceId) ? 'revoked' : 'needs_link';
      this.onChange();
      this.requireReady();
    }
    if (manifest.version > this.meta.ownVersion) {
      this.ownManifest = manifest;
      this.meta.ownVersion = manifest.version;
      this.applyOwnDevicePins();
      this.dropGroupsWithInactiveMembers();
      await this.saveMeta();
    }
    return manifest;
  }

  /**
   * Returns a contact's device list only if their account key is the one the
   * user verified. Pins exactly the signed devices; unpins revoked ones.
   */
  private async trustedContactDevices(account: string, force = false): Promise<DeviceManifest> {
    const manifest = await this.fetchManifest(account, force);
    if (!manifest) throw new Error(`${account} has not set up encrypted chat yet`);
    const contact = this.meta.contacts[account];
    if (!contact) {
      throw new VerificationRequiredError(account, `Verify ${account}'s safety code before exchanging encrypted messages`);
    }
    if (contact.accountKey !== manifest.account_key) {
      throw new VerificationRequiredError(account, `${account}'s identity key changed. Compare the new safety code before continuing`);
    }
    if (manifest.version < contact.version) {
      throw new Error(`The server returned an outdated device list for ${account}`);
    }
    const previouslyPinned = this.device.pinnedDevices(account);
    const active = new Set(manifest.devices.map(device => device.id));
    for (const device of manifest.devices) {
      this.device.pinDevice({ account, deviceId: device.id }, device.fingerprint);
    }
    let changed = manifest.version !== contact.version;
    for (const pinned of previouslyPinned) {
      if (!active.has(pinned.deviceId)) {
        this.device.unpinDevice(pinned);
        changed = true;
      }
    }
    if (changed) {
      contact.version = manifest.version;
      this.dropGroupsWithInactiveMembers();
      await this.saveMeta();
      await this.local.persist();
    }
    return manifest;
  }

  private async refreshContactView(account: string): Promise<ContactView> {
    const manifest = await this.fetchManifest(account).catch(() => null);
    const contact = this.meta.contacts[account];
    let view: ContactView;
    if (!manifest) {
      view = { account, state: 'no_keys', deviceCount: 0 };
    } else {
      const fingerprint = await accountKeyFingerprint(manifest.account_key);
      const ownFingerprint = this.meta.ownAccountKey ? await accountKeyFingerprint(this.meta.ownAccountKey) : undefined;
      view = {
        account,
        state: !contact ? 'unverified' : contact.accountKey === manifest.account_key ? 'verified' : 'changed',
        fingerprint,
        safetyCode: ownFingerprint ? await deriveSafetyCode(ownFingerprint, fingerprint) : undefined,
        deviceCount: manifest.devices.length,
      };
    }
    this.contactViews.set(account, view);
    this.onChange();
    return view;
  }

  /** What the Security panel shows for one contact, including the safety code to compare. */
  async describeContact(account: string): Promise<ContactView> {
    return this.refreshContactView(account.toLocaleLowerCase('en-US'));
  }

  /**
   * The user compared the safety code with the other person and it matched.
   * `fingerprint` is the value that was on screen, so a key swapped by the
   * server between display and click is not accepted.
   */
  async verifyContact(account: string, fingerprint: string): Promise<void> {
    const key = account.toLocaleLowerCase('en-US');
    await this.serial(async () => {
      this.requireReady();
      const manifest = await this.fetchManifest(key, true);
      if (!manifest) throw new Error(`${key} has not set up encrypted chat yet`);
      if (await accountKeyFingerprint(manifest.account_key) !== fingerprint) {
        throw new Error(`${key}'s identity key changed while you were comparing. Compare the new safety code`);
      }
      const previous = this.meta.contacts[key];
      if (previous && previous.accountKey !== manifest.account_key) {
        // A new identity: nothing signed by the old key stays trusted.
        for (const pinned of this.device.pinnedDevices(key)) this.device.unpinDevice(pinned);
      }
      this.meta.contacts[key] = { accountKey: manifest.account_key, fingerprint, verifiedAt: Math.floor(Date.now() / 1000), version: manifest.version };
      this.dropGroupsWithInactiveMembers();
      await this.saveMeta();
      await this.trustedContactDevices(key);
      const waiting = this.meta.pendingWelcomes[key] ?? [];
      delete this.meta.pendingWelcomes[key];
      await this.saveMeta();
      for (const item of waiting) await this.handleMailboxItem(item).catch(() => undefined);
      await this.local.persist();
    });
    this.verificationRequests.delete(key);
    for (const waiter of this.verificationWaiters.get(key) ?? []) waiter.resolve();
    this.verificationWaiters.delete(key);
    await this.refreshContactView(key);
    this.scheduleBackup();
  }

  /** The user chose not to verify now; anything waiting on it fails closed. */
  declineVerification(account: string): void {
    const key = account.toLocaleLowerCase('en-US');
    this.verificationRequests.delete(key);
    for (const waiter of this.verificationWaiters.get(key) ?? []) {
      waiter.reject(new Error(`${key} was not verified. Nothing was sent or decrypted.`));
    }
    this.verificationWaiters.delete(key);
    this.onChange();
  }

  /** Asks the UI to show the safety-code comparison and waits for the user's answer. */
  private waitForVerification(account: string): Promise<void> {
    this.verificationRequests.add(account);
    void this.refreshContactView(account);
    return new Promise((resolve, reject) => {
      const waiters = this.verificationWaiters.get(account) ?? [];
      waiters.push({ resolve, reject });
      this.verificationWaiters.set(account, waiters);
    });
  }

  private async withVerification<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof VerificationRequiredError)) throw error;
        await this.waitForVerification(error.account);
      }
    }
  }

  /**
   * Room joins: is this device signed by an account the user has verified?
   * Waits for the user to verify the account if they have not yet.
   */
  async ensureTrustedDevice(account: string, deviceId: string, fingerprint: string): Promise<void> {
    const key = account.toLocaleLowerCase('en-US');
    this.requireReady();
    await this.withVerification(() => this.serial(async () => {
      const lookup = async (force: boolean) => {
        const manifest = key === this.account ? await this.ownDevices(force) : await this.trustedContactDevices(key, force);
        return manifest.devices.find(device => device.id === deviceId);
      };
      const listed = await lookup(false) ?? await lookup(true);
      if (!listed || listed.fingerprint !== fingerprint.toLowerCase()) {
        throw new Error(`That device is not signed into ${key}'s verified account`);
      }
    }));
    await this.local.persist();
  }

  // ── 4. Direct messages ───────────────────────────────────────────────

  /** Forget conversation groups that still contain a device which is no longer trusted. */
  private dropGroupsWithInactiveMembers(): void {
    for (const [groupId, record] of Object.entries(this.meta.directGroups)) {
      const stale = !this.device.hasGroup(groupId) || record.roster.some(member => {
        const [account, deviceId] = member.split('\u0000');
        return !this.device.isKnownDevice({ account, deviceId });
      });
      if (stale) {
        this.device.deleteGroup(groupId);
        delete this.meta.directGroups[groupId];
      }
    }
  }

  private async directRoster(peer: string): Promise<{ own: DeviceManifest; theirs: DeviceManifest; roster: string[] }> {
    const own = await this.ownDevices();
    const theirs = await this.trustedContactDevices(peer);
    const roster = [
      ...own.devices.map(device => memberKey(this.account, device.id)),
      ...theirs.devices.map(device => memberKey(peer, device.id)),
    ].sort();
    return { own, theirs, roster };
  }

  /** Finds the group for a conversation that matches today's devices, or builds one. */
  private async directGroupFor(peer: string): Promise<string> {
    const { own, theirs, roster } = await this.directRoster(peer);
    const matching = Object.entries(this.meta.directGroups)
      .filter(([groupId, record]) => record.peer === peer && sameList(record.roster, roster) && this.device.hasGroup(groupId))
      .map(([groupId]) => groupId)
      .sort();
    if (matching.length > 0) return matching[0];

    const selfId = this.device.identity.deviceId;
    const wanted = new Map<string, string>();
    for (const device of own.devices) if (device.id !== selfId) wanted.set(memberKey(this.account, device.id), device.fingerprint);
    for (const device of theirs.devices) wanted.set(memberKey(peer, device.id), device.fingerprint);

    const packages: Uint8Array[] = [];
    const included = new Set<string>();
    const targets = [peer, ...(own.devices.length > 1 ? [this.account] : [])];
    for (const account of targets) {
      for (const claimed of await this.directory.claimKeyPackages(account)) {
        const key = memberKey(account, claimed.device_id);
        if (included.has(key) || !wanted.has(key)) continue;
        const bytes = fromBase64(claimed.package);
        // The server chose this package, so check it really belongs to the signed device.
        const described = await this.device.inspectKeyPackage(bytes);
        if (described.account !== account || described.deviceId !== claimed.device_id || described.fingerprint !== wanted.get(key)) {
          throw new Error(`The server returned a key package that does not match ${account}'s signed device list`);
        }
        packages.push(bytes);
        included.add(key);
      }
    }
    if (![...included].some(key => key.startsWith(`${peer}\u0000`))) {
      throw new Error(`${peer} has no device that can receive encrypted messages yet`);
    }

    const groupId = `dm-v2:${[this.account, peer].sort().join('|')}:${crypto.randomUUID()}`;
    const welcome = await this.device.createGroupWithMembers(groupId, packages);
    // Recording the intended roster (not only who was reachable) avoids rebuilding on every message.
    this.meta.directGroups[groupId] = { peer, roster, createdAt: Math.floor(Date.now() / 1000) };
    await this.saveMeta();
    await this.local.persist();
    const payload = JSON.stringify({
      v: 1, type: 'dm_welcome', group_id: groupId, accounts: [this.account, peer].sort(),
      from_device: selfId, welcome: toBase64(welcome),
    });
    await Promise.all([...included].map(key => {
      const [account, deviceId] = key.split('\u0000');
      return this.directory.postMailbox(account, deviceId, payload);
    }));
    return groupId;
  }

  /** Encrypts for every current device of both people. Returns raw MLS bytes. */
  async encryptDirect(peerName: string, plaintext: string): Promise<Uint8Array> {
    const peer = peerName.toLocaleLowerCase('en-US');
    this.requireReady();
    return this.withVerification(() => this.serial(async () => {
      const groupId = await this.directGroupFor(peer);
      const encrypted = await this.device.encrypt(groupId, plaintext);
      await this.local.persist();
      return encrypted;
    }));
  }

  /**
   * Decrypts a direct message. `peerName` is the other person in the
   * conversation as claimed by the server; the group must have been set up
   * for exactly that conversation.
   */
  async decryptDirect(peerName: string, encrypted: Uint8Array): Promise<string> {
    const peer = peerName.toLocaleLowerCase('en-US');
    this.requireReady();
    const groupId = peekMlsGroupId(encrypted);
    if (!groupId) throw new Error('Not an MLS application message');
    if (!this.device.hasGroup(groupId)) await this.drainMailbox();
    return this.serial(async () => {
      if (!this.device.hasGroup(groupId)) {
        if (this.meta.pendingWelcomes[peer]?.length) {
          throw new VerificationRequiredError(peer, `Verify ${peer}'s safety code to read this message`);
        }
        throw new Error('This device does not hold the keys for this message');
      }
      if (this.meta.directGroups[groupId]?.peer !== peer) throw new Error('Message was encrypted for a different conversation');
      const result = await this.device.process(groupId, encrypted);
      await this.local.persist();
      if (result.kind !== 'application') throw new Error('Unexpected MLS handshake message in a direct conversation');
      return result.plaintext;
    });
  }

  /** True if a failed direct message can be retried after the user verifies the sender. */
  hasPendingWelcome(peerName: string): boolean {
    return (this.meta.pendingWelcomes[peerName.toLocaleLowerCase('en-US')]?.length ?? 0) > 0;
  }

  // ── Mailbox: Welcomes waiting for this device ────────────────────────

  async drainMailbox(): Promise<void> {
    if (this.status !== 'ready') return;
    await this.serial(() => this.drainMailboxLocked());
  }

  private async drainMailboxLocked(): Promise<void> {
    const items = await this.directory.drainMailbox(this.device.identity.deviceId);
    if (items.length === 0) return;
    for (const item of items) {
      try {
        await this.handleMailboxItem(item);
      } catch {
        // A malformed or unauthentic item is dropped; it never becomes trusted state.
      }
    }
    await this.local.persist();
    await this.publishKeyPackages().catch(() => undefined);
    this.onChange();
  }

  private async handleMailboxItem(item: MailboxItem): Promise<void> {
    const parsed = JSON.parse(item.payload) as {
      v?: number; type?: string; group_id?: string; accounts?: string[]; from_device?: string; welcome?: string;
    };
    if (parsed.v !== 1 || parsed.type !== 'dm_welcome' || typeof parsed.group_id !== 'string' ||
        typeof parsed.welcome !== 'string' || !Array.isArray(parsed.accounts) || parsed.accounts.length !== 2) {
      throw new Error('Unknown mailbox item');
    }
    const accounts = parsed.accounts.map(value => String(value).toLocaleLowerCase('en-US')).sort();
    if (!accounts.includes(this.account) || accounts[0] === accounts[1]) throw new Error('Welcome is for another conversation');
    const peer = accounts.find(value => value !== this.account)!;
    if (!parsed.group_id.startsWith(`dm-v2:${accounts.join('|')}:`)) throw new Error('Welcome group does not match its conversation');
    if (this.device.hasGroup(parsed.group_id)) return;

    try {
      await this.ownDevices();
      await this.trustedContactDevices(peer, true);
    } catch (error) {
      if (!(error instanceof VerificationRequiredError)) throw error;
      // Keep the Welcome until the user compares the safety code; do not join yet.
      const waiting = this.meta.pendingWelcomes[peer] ?? [];
      if (waiting.length < 8) waiting.push({ from: item.from, payload: item.payload });
      this.meta.pendingWelcomes[peer] = waiting;
      await this.saveMeta();
      this.verificationRequests.add(peer);
      void this.refreshContactView(peer);
      return;
    }
    await this.ownDevices(true);
    // MLS itself rejects the Welcome unless every member is a pinned (signed) device.
    await this.device.acceptWelcomeWithAnyKeyPackage(parsed.group_id, fromBase64(parsed.welcome));
    const members = this.device.groupMemberIdentities(parsed.group_id);
    if (members.some(member => member.account !== this.account && member.account !== peer)) {
      this.device.deleteGroup(parsed.group_id);
      throw new Error('Welcome group contains a third account');
    }
    // Trust the roster the sender intended only as far as it matches the signed lists we see.
    const { roster } = await this.directRoster(peer);
    const actual = members.map(member => memberKey(member.account, member.deviceId)).sort();
    this.meta.directGroups[parsed.group_id] = {
      peer,
      roster: actual.every(member => roster.includes(member)) ? roster : actual,
      createdAt: Math.floor(Date.now() / 1000),
    };
    await this.saveMeta();
  }

  // ── 5. Encrypted backup and recovery ─────────────────────────────────

  /** Uploads soon; several calls in a row produce one upload. */
  scheduleBackup(delayMs = 4000): void {
    if (this.status !== 'ready' || !this.meta.backupKey) return;
    if (this.backupTimer) clearTimeout(this.backupTimer);
    this.backupTimer = setTimeout(() => {
      this.backupTimer = null;
      void this.backupNow().catch(() => undefined);
    }, delayMs);
  }

  async backupNow(): Promise<number> {
    this.requireReady();
    if (!this.meta.backupKey) throw new Error('This device has no backup key');
    const history = (await this.local.exportHistory())
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-BACKUP_HISTORY_LIMIT);
    const document = {
      v: 1,
      history,
      attachmentSecrets: await this.local.exportAttachmentSecrets(),
      contacts: this.meta.contacts,
    };
    const blob = await encryptBackup(fromBase64(this.meta.backupKey), this.account, JSON.stringify(document));
    await this.directory.putBackup(this.device.identity.deviceId, blob);
    return history.length;
  }

  private async restoreBackups(keys: AccountKeys): Promise<number> {
    let restored = 0;
    for (const backup of await this.directory.getBackups()) {
      let document: { v?: number; history?: HistoryEntry[]; attachmentSecrets?: Record<string, EncryptedAttachmentDescriptor>; contacts?: Record<string, ContactRecord> };
      try {
        document = JSON.parse(await decryptBackup(keys.backupKey, this.account, backup.blob));
      } catch {
        continue; // Not encrypted with this recovery key, or tampered with.
      }
      if (document.v !== 1) continue;
      for (const entry of document.history ?? []) {
        await this.local.cacheHistoryEntry(entry);
        restored++;
      }
      if (document.attachmentSecrets) await this.local.importAttachmentSecrets(document.attachmentSecrets);
      // Verifications made on another of the user's devices carry over.
      for (const [account, contact] of Object.entries(document.contacts ?? {})) {
        const existing = this.meta.contacts[account];
        if (!existing || existing.verifiedAt < contact.verifiedAt) this.meta.contacts[account] = contact;
      }
    }
    await this.saveMeta();
    return restored;
  }

  // ── State for the UI ─────────────────────────────────────────────────

  async snapshot(): Promise<SessionSnapshot> {
    const selfId = this.device.identity.deviceId;
    for (const account of new Set([...Object.keys(this.meta.contacts), ...this.verificationRequests])) {
      if (!this.contactViews.has(account)) {
        const contact = this.meta.contacts[account];
        this.contactViews.set(account, { account, state: contact ? 'verified' : 'unverified', fingerprint: contact?.fingerprint, deviceCount: 0 });
      }
    }
    return {
      status: this.status,
      account: this.account,
      deviceId: selfId,
      deviceFingerprint: this.device.localFingerprint,
      accountFingerprint: this.meta.ownAccountKey ? await accountKeyFingerprint(this.meta.ownAccountKey) : undefined,
      unsavedRecoveryKey: this.meta.unsavedRecoveryKey,
      devices: (this.ownManifest?.devices ?? []).map(device => ({ ...device, current: device.id === selfId })),
      revoked: this.ownManifest?.revoked ?? [],
      contacts: Array.from(this.contactViews.values()).sort((a, b) => a.account.localeCompare(b.account)),
      verificationRequests: Array.from(this.verificationRequests).sort(),
    };
  }
}
