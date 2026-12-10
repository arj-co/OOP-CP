/**
 * Browser-side MLS primitives for end-to-end protected conversations.
 *
 * This module deliberately has no network or server dependency. Callers must
 * authenticate a remote device out of band, compare its fingerprint, and pin
 * it with `pinDeviceKeyPackage` before processing it. A server-provided key
 * package alone is not proof of identity.
 */

import {
  clientStateDecoder,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup as createMlsGroup,
  decode,
  encode,
  defaultCapabilities,
  defaultCredentialTypes,
  defaultProposalTypes,
  defaultLifetime,
  generateKeyPackage,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  getGroupMembers,
  isDefaultCredential,
  joinGroup,
  keyPackageDecoder,
  keyPackageEncoder,
  mlsMessageDecoder,
  mlsMessageEncoder,
  mlsExporter,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  processKeyPackage,
  processMessage,
  protocolVersions,
  wireformats,
  zeroOutUint8Array,
  type AuthenticationService,
  type ClientState,
  type Credential,
  type KeyPackage,
  type MlsContext,
  type MlsMessage,
  type PrivateKeyPackage,
} from 'ts-mls';

const CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface MlsDeviceIdentity {
  account: string;
  deviceId: string;
}

export interface MlsDeviceDescription extends MlsDeviceIdentity {
  fingerprint: string;
}

export interface MlsAddMemberResult {
  commit: Uint8Array;
  welcome: Uint8Array;
}

interface MlsDeviceSnapshot {
  version: 1;
  identity: MlsDeviceIdentity;
  publicKeyPackage: string;
  privateKeyPackage: string;
  trustedFingerprints: Array<[string, string]>;
  groups: Array<[string, string]>;
  pendingKeyPackages: Array<[string, string, string, string]>;
  activeRooms: Array<[string, string]>;
}

export type MlsIncomingResult =
  | { kind: 'application'; plaintext: string }
  | { kind: 'state-update' };

type TrustPins = Map<string, string>;

function identityKey(identity: MlsDeviceIdentity): string {
  return `${identity.account}\u0000${identity.deviceId}`;
}

function encodeIdentity(identity: MlsDeviceIdentity): Uint8Array {
  if (!identity.account.trim() || !identity.deviceId.trim()) {
    throw new Error('An account and device ID are required for an MLS identity');
  }
  return encoder.encode(JSON.stringify(identity));
}

function decodeIdentity(credential: Credential): MlsDeviceIdentity {
  if (!isDefaultCredential(credential) || credential.credentialType !== defaultCredentialTypes.basic) {
    throw new Error('Unsupported MLS credential type');
  }
  const parsed: unknown = JSON.parse(decoder.decode(credential.identity));
  if (
    !parsed || typeof parsed !== 'object' ||
    typeof (parsed as MlsDeviceIdentity).account !== 'string' ||
    typeof (parsed as MlsDeviceIdentity).deviceId !== 'string'
  ) {
    throw new Error('Invalid MLS device identity');
  }
  const identity = parsed as MlsDeviceIdentity;
  if (!identity.account || !identity.deviceId) throw new Error('Invalid MLS device identity');
  return identity;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

async function fingerprint(publicKey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', publicKey.slice());
  return toHex(new Uint8Array(digest));
}

export async function deriveDeviceSafetyCode(firstFingerprint: string, secondFingerprint: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/i.test(firstFingerprint) || !/^[0-9a-f]{64}$/i.test(secondFingerprint)) {
    throw new Error('Device fingerprints must be 32-byte SHA-256 values');
  }
  const pair = [firstFingerprint.toLowerCase(), secondFingerprint.toLowerCase()].sort();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(pair.join(':'))));
  const shortCode = toHex(digest.slice(0, 8));
  return shortCode.match(/.{1,4}/g)?.join(' ') ?? shortCode;
}

function createPinnedAuthenticationService(pins: TrustPins): AuthenticationService {
  return {
    batchSize: 32,
    async validateCredentialBatch(batches) {
      for (const batch of batches) {
        for (const item of batch) {
          let id: string;
          try {
            id = identityKey(decodeIdentity(item.credential));
          } catch {
            return { kind: 'error', error: 'Unrecognized MLS device credential' };
          }
          const pinnedFingerprint = pins.get(id);
          if (!pinnedFingerprint) {
            return { kind: 'error', error: 'MLS device identity has not been verified on this device' };
          }
          if (pinnedFingerprint !== await fingerprint(item.signaturePublicKey)) {
            return { kind: 'error', error: 'MLS device key does not match its verified fingerprint' };
          }
        }
      }
      return { kind: 'ok' };
    },
  };
}

function decodeMlsMessage(bytes: Uint8Array): MlsMessage {
  const message = decode(mlsMessageDecoder, bytes);
  if (!message) throw new Error('Invalid MLS message encoding');
  return message;
}

function encodeMlsMessage(message: MlsMessage): Uint8Array {
  return encode(mlsMessageEncoder, message);
}

function decodeKeyPackageMessage(bytes: Uint8Array): KeyPackage {
  const decoded = decodeMlsMessage(bytes);
  if (decoded.wireformat !== wireformats.mls_key_package) throw new Error('Expected an MLS key package');
  return decoded.keyPackage;
}

/** Reads the group ID an MLS application or handshake message is addressed to. */
export function peekMlsGroupId(encodedMessage: Uint8Array): string | undefined {
  const decoded = decodeMlsMessage(encodedMessage);
  if (decoded.wireformat === wireformats.mls_private_message) return decoder.decode(decoded.privateMessage.groupId);
  if (decoded.wireformat === wireformats.mls_public_message) return decoder.decode(decoded.publicMessage.content.groupId);
  return undefined;
}

export class MlsCryptoDevice {
  readonly identity: MlsDeviceIdentity;
  readonly localFingerprint: string;

  private readonly pins: TrustPins;
  private readonly context: MlsContext;
  private readonly publicKeyPackage: KeyPackage;
  private readonly privateKeyPackage: PrivateKeyPackage;
  private readonly groups = new Map<string, ClientState>();
  private readonly pendingKeyPackages = new Map<string, { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage; context: string }>();
  private readonly activeRooms = new Map<string, string>();

  private constructor(
    identity: MlsDeviceIdentity,
    localFingerprint: string,
    pins: TrustPins,
    context: MlsContext,
    publicKeyPackage: KeyPackage,
    privateKeyPackage: PrivateKeyPackage,
  ) {
    this.identity = identity;
    this.localFingerprint = localFingerprint;
    this.pins = pins;
    this.context = context;
    this.publicKeyPackage = publicKeyPackage;
    this.privateKeyPackage = privateKeyPackage;
  }

  static async create(identity: MlsDeviceIdentity): Promise<MlsCryptoDevice> {
    const cipherSuite = await getCiphersuiteImpl(CIPHERSUITE);
    const pins: TrustPins = new Map();
    const context: MlsContext = { cipherSuite, authService: createPinnedAuthenticationService(pins) };
    const generated = await generateKeyPackage({
      credential: {
        credentialType: defaultCredentialTypes.basic,
        identity: encodeIdentity(identity),
      },
      capabilities: defaultCapabilities(),
      lifetime: defaultLifetime(),
      cipherSuite,
    });
    const localFingerprint = await fingerprint(generated.publicPackage.leafNode.signaturePublicKey);
    pins.set(identityKey(identity), localFingerprint);
    return new MlsCryptoDevice(
      identity,
      localFingerprint,
      pins,
      context,
      generated.publicPackage,
      generated.privatePackage,
    );
  }

  /**
   * Restores a device snapshot after the caller decrypts it locally.
   * The snapshot contains private keys in clear form; never persist or transmit
   * these bytes without wrapping them in authenticated encryption first.
   */
  static async restoreFromSnapshot(identity: MlsDeviceIdentity, serialized: Uint8Array): Promise<MlsCryptoDevice> {
    const snapshot = JSON.parse(decoder.decode(serialized)) as MlsDeviceSnapshot;
    if (snapshot.version !== 1 || identityKey(snapshot.identity) !== identityKey(identity)) {
      throw new Error('MLS device snapshot identity or version is invalid');
    }
    const publicPackage = decode(keyPackageDecoder, fromBase64(snapshot.publicKeyPackage));
    const privatePackage = decode(privateKeyPackageDecoder, fromBase64(snapshot.privateKeyPackage));
    if (!publicPackage || !privatePackage) throw new Error('MLS device snapshot key material is invalid');
    if (identityKey(decodeIdentity(publicPackage.leafNode.credential)) !== identityKey(identity)) {
      throw new Error('MLS device snapshot key does not belong to this identity');
    }

    const cipherSuite = await getCiphersuiteImpl(CIPHERSUITE);
    const pins: TrustPins = new Map(snapshot.trustedFingerprints);
    const context: MlsContext = { cipherSuite, authService: createPinnedAuthenticationService(pins) };
    const localFingerprint = await fingerprint(publicPackage.leafNode.signaturePublicKey);
    if (pins.get(identityKey(identity)) !== localFingerprint) {
      throw new Error('MLS device snapshot does not contain a matching self fingerprint');
    }

    const restored = new MlsCryptoDevice(identity, localFingerprint, pins, context, publicPackage, privatePackage);
    for (const [groupId, encodedState] of snapshot.groups) {
      const groupState = decode(clientStateDecoder, fromBase64(encodedState));
      if (!groupState) throw new Error(`MLS device snapshot has invalid state for ${groupId}`);
      restored.groups.set(groupId, groupState);
    }
    for (const [packageId, publicValue, privateValue, context] of snapshot.pendingKeyPackages ?? []) {
      const pendingPublic = decode(keyPackageDecoder, fromBase64(publicValue));
      const pendingPrivate = decode(privateKeyPackageDecoder, fromBase64(privateValue));
      if (!pendingPublic || !pendingPrivate) throw new Error('MLS snapshot contains an invalid pending key package');
      restored.pendingKeyPackages.set(packageId, { publicPackage: pendingPublic, privatePackage: pendingPrivate, context: context ?? '' });
    }
    for (const [roomName, groupId] of snapshot.activeRooms ?? []) {
      if (!restored.groups.has(groupId)) throw new Error(`MLS snapshot references missing room group ${groupId}`);
      restored.activeRooms.set(roomName, groupId);
    }
    return restored;
  }

  /** Returns this device's public MLS key package for relaying to a peer. */
  exportKeyPackage(): Uint8Array {
    return encodeMlsMessage({
      keyPackage: this.publicKeyPackage,
      wireformat: wireformats.mls_key_package,
      version: protocolVersions.mls10,
    });
  }

  /** Creates a one-use key package signed by this device's pinned identity key. */
  async createKeyPackage(context = ''): Promise<Uint8Array> {
    const generated = await generateKeyPackageWithKey({
      credential: this.publicKeyPackage.leafNode.credential,
      capabilities: defaultCapabilities(),
      lifetime: defaultLifetime(),
      cipherSuite: this.context.cipherSuite,
      signatureKeyPair: {
        signKey: this.privateKeyPackage.signaturePrivateKey,
        publicKey: this.publicKeyPackage.leafNode.signaturePublicKey,
      },
    });
    const packageId = toBase64(encode(keyPackageEncoder, generated.publicPackage));
    this.pendingKeyPackages.set(packageId, { ...generated, context });
    return encodeMlsMessage({
      keyPackage: generated.publicPackage,
      wireformat: wireformats.mls_key_package,
      version: protocolVersions.mls10,
    });
  }

  getPendingKeyPackage(context: string): Uint8Array | undefined {
    const found = Array.from(this.pendingKeyPackages.entries()).find(([, value]) => value.context === context);
    if (!found) return undefined;
    return encodeMlsMessage({ keyPackage: found[1].publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
  }

  bindPendingKeyPackageContext(from: string, to: string): void {
    const found = Array.from(this.pendingKeyPackages.values()).find(value => value.context === from);
    if (!found) throw new Error('The pending MLS key package context was not found');
    found.context = to;
  }

  /** Read a key package's identity and fingerprint; this does not trust or pin it. */
  async inspectKeyPackage(encodedPackage: Uint8Array): Promise<MlsDeviceDescription> {
    const decoded = decodeMlsMessage(encodedPackage);
    if (decoded.wireformat !== wireformats.mls_key_package) throw new Error('Expected an MLS key package');
    const remote = decoded.keyPackage;
    return {
      ...decodeIdentity(remote.leafNode.credential),
      fingerprint: await fingerprint(remote.leafNode.signaturePublicKey),
    };
  }

  /**
   * Pins a key package only after the caller has compared its fingerprint with
   * the other person through a trusted, out-of-band channel.
   */
  async pinDeviceKeyPackage(
    encodedPackage: Uint8Array,
    expected: MlsDeviceIdentity,
    verifiedFingerprint: string,
  ): Promise<void> {
    const inspected = await this.inspectKeyPackage(encodedPackage);
    if (identityKey(inspected) !== identityKey(expected)) {
      throw new Error('MLS key package identity does not match the expected account/device');
    }
    if (inspected.fingerprint !== verifiedFingerprint.toLowerCase()) {
      throw new Error('MLS key package fingerprint did not match the verified value');
    }
    this.pins.set(identityKey(expected), inspected.fingerprint);
  }

  /**
   * Trusts a device because a verified account identity key signed it into
   * the account's device list. The caller must have checked that signature.
   */
  pinDevice(identity: MlsDeviceIdentity, verifiedFingerprint: string): void {
    if (!/^[0-9a-f]{64}$/.test(verifiedFingerprint)) throw new Error('Device fingerprint must be a SHA-256 value');
    const key = identityKey(identity);
    if (key === identityKey(this.identity)) return;
    this.pins.set(key, verifiedFingerprint);
  }

  /** Stops trusting a device, for example after its account revoked it. */
  unpinDevice(identity: MlsDeviceIdentity): void {
    const key = identityKey(identity);
    if (key !== identityKey(this.identity)) this.pins.delete(key);
  }

  pinnedDevices(account: string): MlsDeviceDescription[] {
    const found: MlsDeviceDescription[] = [];
    for (const [key, pinned] of this.pins) {
      const [pinnedAccount, deviceId] = key.split('\u0000');
      if (pinnedAccount === account) found.push({ account: pinnedAccount, deviceId, fingerprint: pinned });
    }
    return found;
  }

  /** One-use key packages that are still waiting to be used, for a context label. */
  listPendingKeyPackages(context: string): Uint8Array[] {
    return Array.from(this.pendingKeyPackages.values())
      .filter(value => value.context === context)
      .map(value => encodeMlsMessage({ keyPackage: value.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 }));
  }

  /**
   * Creates a group and adds every listed device in one commit. The single
   * Welcome that comes back lets each of those devices join.
   */
  async createGroupWithMembers(groupId: string, encodedKeyPackages: Uint8Array[]): Promise<Uint8Array> {
    await this.createGroup(groupId);
    try {
      const state = this.requireGroup(groupId);
      const proposals = [];
      for (const encoded of encodedKeyPackages) {
        proposals.push(await processKeyPackage({ context: this.context, state, keyPackage: decodeKeyPackageMessage(encoded) }));
      }
      const committed = await createCommit({ context: this.context, state, extraProposals: proposals, ratchetTreeExtension: true });
      this.groups.set(groupId, committed.newState);
      committed.consumed.forEach(zeroOutUint8Array);
      if (!committed.welcome) throw new Error('MLS did not create a Welcome for the added devices');
      return encodeMlsMessage(committed.welcome);
    } catch (error) {
      this.groups.delete(groupId);
      throw error;
    }
  }

  /**
   * Joins a group from a Welcome without being told which local key package
   * it was made for: one-use packages are tried first, then the long-lived one.
   */
  async acceptWelcomeWithAnyKeyPackage(groupId: string, encodedWelcome: Uint8Array): Promise<void> {
    if (this.groups.has(groupId)) throw new Error('MLS group already exists on this device');
    const decoded = decodeMlsMessage(encodedWelcome);
    if (decoded.wireformat !== wireformats.mls_welcome) throw new Error('Expected an MLS Welcome');
    const candidates: Array<{ id?: string; publicPackage: KeyPackage; privatePackage: PrivateKeyPackage }> = [
      ...Array.from(this.pendingKeyPackages.entries(), ([id, value]) => ({ id, publicPackage: value.publicPackage, privatePackage: value.privatePackage })),
      { publicPackage: this.publicKeyPackage, privatePackage: this.privateKeyPackage },
    ];
    let lastError: unknown = new Error('No local key package matches this MLS Welcome');
    for (const candidate of candidates) {
      let state: ClientState;
      try {
        state = await joinGroup({ context: this.context, welcome: decoded.welcome, keyPackage: candidate.publicPackage, privateKeys: candidate.privatePackage });
      } catch (error) {
        lastError = error;
        continue;
      }
      if (decoder.decode(state.groupContext.groupId) !== groupId) throw new Error('MLS Welcome is for a different group than announced');
      this.groups.set(groupId, state);
      if (candidate.id) this.pendingKeyPackages.delete(candidate.id);
      return;
    }
    throw lastError instanceof Error ? lastError : new Error('MLS Welcome could not be processed');
  }

  async createGroup(groupId: string, ownPackageMessage?: Uint8Array): Promise<void> {
    if (!groupId.trim()) throw new Error('An MLS group ID is required');
    if (this.groups.has(groupId)) throw new Error('MLS group already exists on this device');
    const ownPackage = ownPackageMessage ? decodeKeyPackageMessage(ownPackageMessage) : this.publicKeyPackage;
    const packageId = toBase64(encode(keyPackageEncoder, ownPackage));
    const pending = ownPackageMessage ? this.pendingKeyPackages.get(packageId) : undefined;
    if (ownPackageMessage && !pending) throw new Error('The one-use local MLS key package is unavailable');
    const state = await createMlsGroup({
      context: this.context,
      groupId: encoder.encode(groupId),
      keyPackage: ownPackage,
      privateKeyPackage: pending?.privatePackage ?? this.privateKeyPackage,
    });
    this.groups.set(groupId, state);
    if (ownPackageMessage) this.pendingKeyPackages.delete(packageId);
  }

  hasGroup(groupId: string): boolean {
    return this.groups.has(groupId);
  }

  groupIds(): string[] {
    return Array.from(this.groups.keys());
  }

  groupMemberIdentities(groupId: string): MlsDeviceIdentity[] {
    return getGroupMembers(this.requireGroup(groupId)).map(member => decodeIdentity(member.credential));
  }

  async deriveRoomMediaKey(groupId: string): Promise<{ key: Uint8Array; epoch: number }> {
    const state = this.requireGroup(groupId);
    const epoch = Number(state.groupContext.epoch);
    if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 0x7fffffff) throw new Error('MLS epoch cannot be used as a LiveKit key index');
    const context = encoder.encode(`${groupId}\u0000${epoch}`);
    const key = await mlsExporter(state.keySchedule.exporterSecret, 'ChatDesk LiveKit media E2EE v1', context, 32, this.context.cipherSuite);
    return { key, epoch };
  }

  setActiveRoomGroup(roomName: string, groupId: string): void {
    if (!roomName.trim() || !this.groups.has(groupId)) throw new Error('Room group is not available on this device');
    this.activeRooms.set(roomName.toLocaleLowerCase('en-US'), groupId);
  }

  getActiveRoomGroup(roomName: string): string | undefined {
    return this.activeRooms.get(roomName.toLocaleLowerCase('en-US'));
  }

  clearActiveRoomGroup(roomName: string): void {
    this.activeRooms.delete(roomName.toLocaleLowerCase('en-US'));
  }

  deleteGroup(groupId: string): void {
    this.groups.delete(groupId);
    for (const [roomName, activeGroupId] of this.activeRooms) {
      if (activeGroupId === groupId) this.activeRooms.delete(roomName);
    }
  }

  isPinnedDevice(identity: MlsDeviceIdentity, expectedFingerprint: string): boolean {
    return this.pins.get(identityKey(identity)) === expectedFingerprint.toLowerCase();
  }

  isKnownDevice(identity: MlsDeviceIdentity): boolean {
    return this.pins.has(identityKey(identity));
  }

  async addMember(groupId: string, encodedKeyPackage: Uint8Array): Promise<MlsAddMemberResult> {
    const state = this.requireGroup(groupId);
    const decoded = decodeMlsMessage(encodedKeyPackage);
    if (decoded.wireformat !== wireformats.mls_key_package) throw new Error('Expected an MLS key package');
    const proposal = await processKeyPackage({
      context: this.context,
      state,
      keyPackage: decoded.keyPackage,
    });
    const committed = await createCommit({
      context: this.context,
      state,
      extraProposals: [proposal],
      ratchetTreeExtension: true,
    });
    this.groups.set(groupId, committed.newState);
    committed.consumed.forEach(zeroOutUint8Array);
    if (!committed.welcome) throw new Error('MLS did not create a Welcome for the added device');
    return {
      commit: encodeMlsMessage(committed.commit),
      welcome: encodeMlsMessage(committed.welcome),
    };
  }

  async acceptWelcome(groupId: string, encodedWelcome: Uint8Array, ownPackageMessage?: Uint8Array): Promise<void> {
    if (this.groups.has(groupId)) throw new Error('MLS group already exists on this device');
    const decoded = decodeMlsMessage(encodedWelcome);
    if (decoded.wireformat !== wireformats.mls_welcome) throw new Error('Expected an MLS Welcome');
    const ownPackage = ownPackageMessage ? decodeKeyPackageMessage(ownPackageMessage) : this.publicKeyPackage;
    const packageId = toBase64(encode(keyPackageEncoder, ownPackage));
    const pending = ownPackageMessage ? this.pendingKeyPackages.get(packageId) : undefined;
    if (ownPackageMessage && !pending) throw new Error('The one-use local MLS key package is unavailable');
    const state = await joinGroup({
      context: this.context,
      welcome: decoded.welcome,
      keyPackage: ownPackage,
      privateKeys: pending?.privatePackage ?? this.privateKeyPackage,
    });
    this.groups.set(groupId, state);
    if (ownPackageMessage) this.pendingKeyPackages.delete(packageId);
  }

  async encrypt(groupId: string, plaintext: string): Promise<Uint8Array> {
    const result = await createApplicationMessage({
      context: this.context,
      state: this.requireGroup(groupId),
      message: encoder.encode(plaintext),
    });
    this.groups.set(groupId, result.newState);
    result.consumed.forEach(zeroOutUint8Array);
    return encodeMlsMessage(result.message);
  }

  async process(groupId: string, encodedMessage: Uint8Array): Promise<MlsIncomingResult> {
    const decoded = decodeMlsMessage(encodedMessage);
    if (decoded.wireformat !== wireformats.mls_private_message && decoded.wireformat !== wireformats.mls_public_message) {
      throw new Error('Expected an MLS private or public message');
    }
    const result = await processMessage({
      context: this.context,
      state: this.requireGroup(groupId),
      message: decoded,
    });
    this.groups.set(groupId, result.newState);
    result.consumed.forEach(zeroOutUint8Array);
    if (result.kind === 'newState') return { kind: 'state-update' };
    return { kind: 'application', plaintext: decoder.decode(result.message) };
  }

  async removeMember(groupId: string, member: MlsDeviceIdentity): Promise<Uint8Array> {
    const state = this.requireGroup(groupId);
    const memberIndex = getGroupMembers(state).findIndex(candidate => {
      try {
        return identityKey(decodeIdentity(candidate.credential)) === identityKey(member);
      } catch {
        return false;
      }
    });
    if (memberIndex < 0) throw new Error('MLS member is not in this group');
    const committed = await createCommit({
      context: this.context,
      state,
      extraProposals: [{
        proposalType: defaultProposalTypes.remove,
        remove: { removed: memberIndex },
      }],
    });
    this.groups.set(groupId, committed.newState);
    committed.consumed.forEach(zeroOutUint8Array);
    return encodeMlsMessage(committed.commit);
  }

  /**
   * Serializes one MLS group state. Callers must encrypt it before persistence;
   * do not copy this ratchet state to concurrently active devices.
   */
  exportGroupState(groupId: string): Uint8Array {
    return encode(clientStateEncoder, this.requireGroup(groupId));
  }

  /** Serializes the device's private keys, trust pins, and group ratchets. */
  exportSnapshotForEncryption(): Uint8Array {
    const snapshot: MlsDeviceSnapshot = {
      version: 1,
      identity: this.identity,
      publicKeyPackage: toBase64(encode(keyPackageEncoder, this.publicKeyPackage)),
      privateKeyPackage: toBase64(encode(privateKeyPackageEncoder, this.privateKeyPackage)),
      trustedFingerprints: Array.from(this.pins.entries()),
      groups: Array.from(this.groups.entries(), ([groupId, state]) => [
        groupId,
        toBase64(encode(clientStateEncoder, state)),
      ]),
      pendingKeyPackages: Array.from(this.pendingKeyPackages.entries(), ([packageId, pair]) => [
        packageId,
        toBase64(encode(keyPackageEncoder, pair.publicPackage)),
        toBase64(encode(privateKeyPackageEncoder, pair.privatePackage)),
        pair.context,
      ]),
      activeRooms: Array.from(this.activeRooms.entries()),
    };
    return encoder.encode(JSON.stringify(snapshot));
  }

  /** Restores a previously exported group state into this device instance. */
  restoreGroupState(groupId: string, serializedState: Uint8Array): void {
    const decoded = decode(clientStateDecoder, serializedState);
    if (!decoded) throw new Error('Invalid serialized MLS group state');
    this.groups.set(groupId, decoded);
  }

  private requireGroup(groupId: string): ClientState {
    const state = this.groups.get(groupId);
    if (!state) throw new Error(`No MLS group state exists for ${groupId}`);
    return state;
  }
}

