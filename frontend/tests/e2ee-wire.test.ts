import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeMlsControl, decodeMlsMessage, encodeMlsControl, encodeMlsMessage, isMlsEnvelope } from '../src/crypto/wire.ts';

test('MLS message envelope round trips binary packet bytes without exposing text', () => {
  const packet = new Uint8Array([0, 12, 255, 1, 8]);
  const encoded = encodeMlsMessage(packet);
  assert.equal(encoded.includes('hello'), false);
  assert.deepEqual(decodeMlsMessage(encoded), packet);
  assert.equal(decodeMlsMessage('legacy plaintext'), null);
  assert.equal(isMlsEnvelope(encoded), true);
});

test('MLS control envelope is versioned and bounded', () => {
  const packet = { version: 1 as const, type: 'key_package_request' as const, device_id: 'device-a' };
  const encoded = encodeMlsControl(packet);
  assert.deepEqual(decodeMlsControl(encoded), packet);
  assert.equal(decodeMlsControl('normal chat text'), null);
  assert.throws(() => decodeMlsControl(`MLSCTL1:${'A'.repeat(30_000)}`), /size/);
  const malformed = `MLSCTL1:${btoa(JSON.stringify({ version: 1, type: 'welcome', group_id: 'g' }))}`;
  assert.throws(() => decodeMlsControl(malformed), /inviter_device_id/);
  const unknown = `MLSCTL1:${btoa(JSON.stringify({ version: 2, type: 'welcome' }))}`;
  assert.throws(() => decodeMlsControl(unknown), /Unsupported/);
});

test('room MLS membership controls round-trip as opaque, versioned controls', () => {
  const controls = [
    { version: 1 as const, type: 'room_key_package_request' as const, room: 'design', device_id: 'device-2', fingerprint: 'ab'.repeat(32), package: 'package-bytes' },
    { version: 1 as const, type: 'room_key_package' as const, room: 'design', group_id: 'group-1', device_id: 'device-1', fingerprint: 'cd'.repeat(32), package: 'package-bytes' },
    { version: 1 as const, type: 'room_join_verified' as const, room: 'design', group_id: 'group-1', device_id: 'device-2' },
    { version: 1 as const, type: 'room_commit' as const, room: 'design', group_id: 'group-1', commit: 'commit-bytes' },
    { version: 1 as const, type: 'room_welcome' as const, room: 'design', group_id: 'group-1', target_account: 'alice', target_device_id: 'device-2', inviter_device_id: 'device-1', inviter_package: 'key-package', welcome: 'welcome-bytes' },
  ];
  for (const control of controls) assert.deepEqual(decodeMlsControl(encodeMlsControl(control)), control);
  assert.throws(() => decodeMlsControl(`MLSCTL1:${btoa(JSON.stringify({ version: 1, type: 'room_commit', room: '', group_id: 'x', commit: 'y' }))}`), /room/);
});
