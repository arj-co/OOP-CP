/**
 * Client for the bridge's E2EE directory. The bridge is not trusted: every
 * answer is checked by the caller (signatures, fingerprints) before use.
 */
import type { SignedManifest } from './account';

export interface ClaimedKeyPackage {
  device_id: string;
  package: string;
}

export interface MailboxItem {
  from: string;
  payload: string;
}

export interface E2eeDirectoryClient {
  getManifest(account: string): Promise<SignedManifest | null>;
  putManifest(signed: SignedManifest, reset: boolean): Promise<void>;
  putKeyPackages(deviceId: string, packages: string[], fallback?: string): Promise<number>;
  claimKeyPackages(account: string): Promise<ClaimedKeyPackage[]>;
  postMailbox(toAccount: string, toDevice: string, payload: string): Promise<void>;
  drainMailbox(deviceId: string): Promise<MailboxItem[]>;
  putBackup(deviceId: string, blob: string): Promise<void>;
  getBackups(): Promise<Array<{ device_id: string; blob: string }>>;
}

export function createHttpDirectory(baseUrl: () => string, token: () => string | null): E2eeDirectoryClient {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const bearer = token();
    if (!bearer) throw new Error('Sign in before using encrypted chat');
    const response = await fetch(`${baseUrl()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = await response.json().catch(() => ({})) as T & { error?: string };
    if (!response.ok) throw new Error(parsed.error || `Encryption directory request failed (${response.status})`);
    return parsed;
  }
  return {
    async getManifest(account) {
      return (await call<{ signed: SignedManifest | null }>('GET', `/api/e2ee/devices/${encodeURIComponent(account)}`)).signed;
    },
    async putManifest(signed, reset) {
      await call('POST', '/api/e2ee/devices', { ...signed, reset });
    },
    async putKeyPackages(deviceId, packages, fallback) {
      return (await call<{ available: number }>('POST', '/api/e2ee/keypackages', { device_id: deviceId, packages, fallback })).available;
    },
    async claimKeyPackages(account) {
      return (await call<{ packages: ClaimedKeyPackage[] }>('POST', '/api/e2ee/keypackages/claim', { account })).packages;
    },
    async postMailbox(toAccount, toDevice, payload) {
      await call('POST', '/api/e2ee/mailbox', { to_account: toAccount, to_device: toDevice, payload });
    },
    async drainMailbox(deviceId) {
      return (await call<{ items: MailboxItem[] }>('POST', '/api/e2ee/mailbox/drain', { device_id: deviceId })).items;
    },
    async putBackup(deviceId, blob) {
      await call('POST', '/api/e2ee/backup', { device_id: deviceId, blob });
    },
    async getBackups() {
      return (await call<{ backups: Array<{ device_id: string; blob: string }> }>('GET', '/api/e2ee/backup')).backups;
    },
  };
}
