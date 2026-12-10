import { ExternalE2EEKeyProvider } from 'livekit-client';

/** LiveKit provider whose key index is the MLS room epoch on every device. */
export class MlsLiveKitKeyProvider extends ExternalE2EEKeyProvider {
  private currentEpoch = -1;

  constructor() {
    super({ keySize: 256, ratchetWindowSize: 8, keyringSize: 16 });
  }

  async setMlsEpochKey(key: Uint8Array, epoch: number): Promise<void> {
    if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 0x7fffffff) {
      throw new Error('Room MLS epoch cannot be used as a LiveKit E2EE key index');
    }
    if (epoch === this.currentEpoch) return;
    if (epoch < this.currentEpoch) throw new Error('Refusing to roll back the LiveKit E2EE key epoch');
    const material = await crypto.subtle.importKey(
      'raw', key.slice().buffer as ArrayBuffer, 'HKDF', false, ['deriveBits', 'deriveKey'],
    );
    this.onSetEncryptionKey(material, undefined, epoch);
    this.currentEpoch = epoch;
  }
}
