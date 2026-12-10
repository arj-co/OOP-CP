import { MlsCryptoDevice } from './mls';
import type { EncryptedAttachmentDescriptor } from './attachments';
import type { HistoryEntry } from '../types';

const DB_NAME = 'chatdesk-e2ee-v1';
const STORE_NAME = 'devices';
const HISTORY_STORE = 'history';

interface VaultRecord {
  accountKey: string;
  deviceId: string;
  wrappingKey: CryptoKey;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
  attachmentSecretsIv?: Uint8Array;
  attachmentSecretsCiphertext?: ArrayBuffer;
  metaIv?: Uint8Array;
  metaCiphertext?: ArrayBuffer;
}

export interface LocalMlsDevice {
  device: MlsCryptoDevice;
  persist(): Promise<void>;
  getAttachmentSecret(attachmentId: string): Promise<EncryptedAttachmentDescriptor | undefined>;
  storeAttachmentSecret(attachmentId: string, descriptor: EncryptedAttachmentDescriptor): Promise<void>;
  cacheHistoryEntry(entry: HistoryEntry): Promise<void>;
  getCachedHistory(messageIds: string[]): Promise<Map<string, HistoryEntry>>;
  /** Small encrypted JSON document for account, trust, and conversation bookkeeping. */
  loadMeta<T>(): Promise<T | undefined>;
  saveMeta<T>(meta: T): Promise<void>;
  /** Everything a recovery backup needs: decrypted history and attachment keys. */
  exportHistory(): Promise<HistoryEntry[]>;
  exportAttachmentSecrets(): Promise<Record<string, EncryptedAttachmentDescriptor>>;
  importAttachmentSecrets(secrets: Record<string, EncryptedAttachmentDescriptor>): Promise<void>;
}

interface EncryptedHistoryRecord {
  cacheId: string;
  accountKey: string;
  msgId: string;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

function openVault(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'accountKey' });
      if (!db.objectStoreNames.contains(HISTORY_STORE)) {
        const history = db.createObjectStore(HISTORY_STORE, { keyPath: 'cacheId' });
        history.createIndex('accountKey', 'accountKey', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the local encryption vault'));
  });
}

async function readRecord(db: IDBDatabase, accountKey: string): Promise<VaultRecord | undefined> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(accountKey);
    request.onsuccess = () => resolve(request.result as VaultRecord | undefined);
    request.onerror = () => reject(request.error ?? new Error('Could not read the local encryption vault'));
  });
}

async function writeRecord(db: IDBDatabase, patch: Partial<VaultRecord> & Pick<VaultRecord, 'accountKey'>): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(patch.accountKey);
    request.onsuccess = () => store.put({ ...(request.result as VaultRecord | undefined), ...patch });
    request.onerror = () => transaction.abort();
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Could not save local encryption state'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Saving local encryption state was aborted'));
  });
}

async function readAttachmentSecrets(record: VaultRecord): Promise<Record<string, EncryptedAttachmentDescriptor>> {
  if (!record.attachmentSecretsIv || !record.attachmentSecretsCiphertext) return {};
  const clear = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: record.attachmentSecretsIv.slice().buffer as ArrayBuffer },
    record.wrappingKey,
    record.attachmentSecretsCiphertext,
  );
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear)) as Record<string, EncryptedAttachmentDescriptor>;
}

async function writeAttachmentSecrets(
  db: IDBDatabase,
  record: VaultRecord,
  secrets: Record<string, EncryptedAttachmentDescriptor>,
): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer },
    record.wrappingKey,
    new TextEncoder().encode(JSON.stringify(secrets)).slice().buffer as ArrayBuffer,
  );
  await writeRecord(db, { accountKey: record.accountKey, attachmentSecretsIv: iv, attachmentSecretsCiphertext: ciphertext });
}

function localDevice(device: MlsCryptoDevice, record: VaultRecord, db: IDBDatabase): LocalMlsDevice {
  return {
    device,
    persist: () => save(device, record, db),
    async getAttachmentSecret(attachmentId) {
      const secrets = await readAttachmentSecrets(record);
      return secrets[attachmentId];
    },
    async storeAttachmentSecret(attachmentId, descriptor) {
      const secrets = await readAttachmentSecrets(record);
      secrets[attachmentId] = descriptor;
      await writeAttachmentSecrets(db, record, secrets);
      const updated = await readRecord(db, record.accountKey);
      if (updated) {
        record.attachmentSecretsIv = updated.attachmentSecretsIv;
        record.attachmentSecretsCiphertext = updated.attachmentSecretsCiphertext;
      }
    },
    async cacheHistoryEntry(entry) {
      if (!entry.msg_id || !['direct', 'room'].includes(entry.type)) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer }, record.wrappingKey,
        new TextEncoder().encode(JSON.stringify(entry)).slice().buffer as ArrayBuffer,
      );
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(HISTORY_STORE, 'readwrite');
        tx.objectStore(HISTORY_STORE).put({
          cacheId: `${record.accountKey}:${entry.msg_id}`, accountKey: record.accountKey,
          msgId: entry.msg_id, iv, ciphertext,
        } satisfies EncryptedHistoryRecord);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not save encrypted local history'));
        tx.onabort = () => reject(tx.error ?? new Error('Saving encrypted local history was aborted'));
      });
    },
    async loadMeta<T>() {
      const current = await readRecord(db, record.accountKey);
      if (!current?.metaIv || !current.metaCiphertext) return undefined;
      const clear = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: current.metaIv.slice().buffer as ArrayBuffer }, record.wrappingKey, current.metaCiphertext,
      );
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear)) as T;
    },
    async saveMeta<T>(meta: T) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer }, record.wrappingKey,
        new TextEncoder().encode(JSON.stringify(meta)).slice().buffer as ArrayBuffer,
      );
      await writeRecord(db, { accountKey: record.accountKey, metaIv: iv, metaCiphertext: ciphertext });
    },
    async exportHistory() {
      const rows = await new Promise<EncryptedHistoryRecord[]>((resolve, reject) => {
        const tx = db.transaction(HISTORY_STORE, 'readonly');
        const request = tx.objectStore(HISTORY_STORE).index('accountKey').getAll(record.accountKey);
        request.onsuccess = () => resolve(request.result as EncryptedHistoryRecord[]);
        request.onerror = () => reject(request.error ?? new Error('Could not read encrypted local history'));
      });
      const entries: HistoryEntry[] = [];
      for (const row of rows) {
        try {
          const clear = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: row.iv.slice().buffer as ArrayBuffer }, record.wrappingKey, row.ciphertext,
          );
          entries.push(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear)) as HistoryEntry);
        } catch {
          // Skip a damaged entry.
        }
      }
      return entries;
    },
    async exportAttachmentSecrets() {
      const current = await readRecord(db, record.accountKey);
      return current ? readAttachmentSecrets(current) : {};
    },
    async importAttachmentSecrets(imported) {
      const current = await readRecord(db, record.accountKey);
      const secrets = current ? await readAttachmentSecrets(current) : {};
      await writeAttachmentSecrets(db, record, { ...imported, ...secrets });
      const updated = await readRecord(db, record.accountKey);
      if (updated) {
        record.attachmentSecretsIv = updated.attachmentSecretsIv;
        record.attachmentSecretsCiphertext = updated.attachmentSecretsCiphertext;
      }
    },
    async getCachedHistory(messageIds) {
      const wanted = new Set(messageIds);
      if (!wanted.size) return new Map();
      const rows = await new Promise<EncryptedHistoryRecord[]>((resolve, reject) => {
        const tx = db.transaction(HISTORY_STORE, 'readonly');
        const request = tx.objectStore(HISTORY_STORE).index('accountKey').getAll(record.accountKey);
        request.onsuccess = () => resolve(request.result as EncryptedHistoryRecord[]);
        request.onerror = () => reject(request.error ?? new Error('Could not read encrypted local history'));
      });
      const cached = new Map<string, HistoryEntry>();
      for (const row of rows) {
        if (!wanted.has(row.msgId)) continue;
        try {
          const clear = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: row.iv.slice().buffer as ArrayBuffer }, record.wrappingKey, row.ciphertext,
          );
          cached.set(row.msgId, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear)) as HistoryEntry);
        } catch {
          // A damaged local cache entry must not prevent other history from loading.
        }
      }
      return cached;
    },
  };
}

export async function loadLocalMlsDevice(account: string): Promise<LocalMlsDevice> {
  if (!globalThis.indexedDB || !globalThis.crypto?.subtle) {
    throw new Error('This browser cannot securely persist end-to-end encryption keys');
  }
  const normalized = account.toLocaleLowerCase('en-US');
  const db = await openVault();
  const accountKey = `account:${normalized}`;
  try {
    let record = await readRecord(db, accountKey);
    if (!record) {
      const deviceId = crypto.randomUUID();
      const device = await MlsCryptoDevice.create({ account: normalized, deviceId });
      const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      record = { accountKey, deviceId, wrappingKey, iv: crypto.getRandomValues(new Uint8Array(12)), ciphertext: new ArrayBuffer(0) };
      // Store the whole record once (wrapping key and device ID included); later saves only patch it.
      await writeRecord(db, record);
      const local = localDevice(device, record, db);
      await local.persist();
      return local;
    }

    const snapshot = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv.slice().buffer as ArrayBuffer }, record.wrappingKey, record.ciphertext);
    const device = await MlsCryptoDevice.restoreFromSnapshot({ account: normalized, deviceId: record.deviceId }, new Uint8Array(snapshot));
    return localDevice(device, record, db);
  } catch (error) {
    db.close();
    throw new Error(`Local MLS keys could not be restored; refusing to create a replacement identity. ${error instanceof Error ? error.message : ''}`);
  }
}

async function save(device: MlsCryptoDevice, record: VaultRecord, db: IDBDatabase): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const snapshot = device.exportSnapshotForEncryption();
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer },
    record.wrappingKey,
    snapshot.slice().buffer as ArrayBuffer,
  );
  await writeRecord(db, { accountKey: record.accountKey, iv, ciphertext });
}
