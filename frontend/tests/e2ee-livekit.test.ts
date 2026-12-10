import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MlsLiveKitKeyProvider } from '../src/crypto/livekit.ts';

test('LiveKit E2EE provider synchronizes keys by MLS epoch and rejects rollback', async () => {
  const provider = new MlsLiveKitKeyProvider();
  const firstKey = new Uint8Array(32).fill(7);
  const secondKey = new Uint8Array(32).fill(9);
  await provider.setMlsEpochKey(firstKey, 4);
  assert.equal(provider.getKeys().length, 1);
  assert.equal(provider.getKeys()[0].keyIndex, 4);
  await provider.setMlsEpochKey(firstKey, 4);
  assert.equal(provider.getKeys().length, 1);
  await provider.setMlsEpochKey(secondKey, 5);
  assert.equal(provider.getKeys().length, 2);
  assert.equal(provider.getLatestManuallySetKeyIndex(), 5);
  await assert.rejects(provider.setMlsEpochKey(firstKey, 4), /roll back/);
});
