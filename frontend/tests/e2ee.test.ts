import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveDeviceSafetyCode, MlsCryptoDevice } from '../src/crypto/mls.ts';

test('device safety code is symmetric for the same two fingerprints', async () => {
  const alice = '11'.repeat(32);
  const bob = 'ab'.repeat(32);
  assert.equal(await deriveDeviceSafetyCode(alice, bob), await deriveDeviceSafetyCode(bob, alice));
  await assert.rejects(() => deriveDeviceSafetyCode('invalid', bob), /32-byte SHA-256/);
});

test('MLS protects verified-device messages and restores the same device state', async () => {
  const aliceId = { account: 'alice', deviceId: 'alice-laptop' };
  const bobId = { account: 'bob', deviceId: 'bob-phone' };
  const alice = await MlsCryptoDevice.create(aliceId);
  const bob = await MlsCryptoDevice.create(bobId);
  const bobKeyPackage = bob.exportKeyPackage();

  const inspectedBob = await alice.inspectKeyPackage(bobKeyPackage);
  assert.deepEqual({ account: inspectedBob.account, deviceId: inspectedBob.deviceId }, bobId);
  await alice.createGroup('dm:alice:bob');
  await assert.rejects(() => alice.addMember('dm:alice:bob', bobKeyPackage), /not been verified/);
  await alice.pinDeviceKeyPackage(bobKeyPackage, bobId, inspectedBob.fingerprint);
  const invite = await alice.addMember('dm:alice:bob', bobKeyPackage);
  const aliceKeyPackage = alice.exportKeyPackage();
  const inspectedAlice = await bob.inspectKeyPackage(aliceKeyPackage);
  await bob.pinDeviceKeyPackage(aliceKeyPackage, aliceId, inspectedAlice.fingerprint);
  await bob.acceptWelcome('dm:alice:bob', invite.welcome);

  const secret = 'only the two verified devices should read this';
  const encrypted = await alice.encrypt('dm:alice:bob', secret);
  assert.equal(new TextDecoder().decode(encrypted).includes(secret), false);
  assert.deepEqual(await bob.process('dm:alice:bob', encrypted), { kind: 'application', plaintext: secret });

  const snapshot = alice.exportSnapshotForEncryption();
  const restoredAlice = await MlsCryptoDevice.restoreFromSnapshot(aliceId, snapshot);
  const reply = await bob.encrypt('dm:alice:bob', 'state restore works');
  assert.deepEqual(await restoredAlice.process('dm:alice:bob', reply), {
    kind: 'application',
    plaintext: 'state restore works',
  });
});

test('an unverified or mismatched device fingerprint is rejected', async () => {
  const alice = await MlsCryptoDevice.create({ account: 'alice', deviceId: 'laptop' });
  const bobId = { account: 'bob', deviceId: 'phone' };
  const bob = await MlsCryptoDevice.create(bobId);
  const keyPackage = bob.exportKeyPackage();
  const inspected = await alice.inspectKeyPackage(keyPackage);

  await assert.rejects(
    () => alice.pinDeviceKeyPackage(keyPackage, bobId, '00'.repeat(32)),
    /fingerprint did not match/,
  );
  await alice.pinDeviceKeyPackage(keyPackage, bobId, inspected.fingerprint);
  await alice.createGroup('room:test');
  await assert.doesNotReject(() => alice.addMember('room:test', keyPackage));
});

test('each conversation uses distinct one-use key packages under the same device identity', async () => {
  const aliceId = { account: 'alice', deviceId: 'laptop' };
  const bobId = { account: 'bob', deviceId: 'phone' };
  const alice = await MlsCryptoDevice.create(aliceId);
  const bob = await MlsCryptoDevice.create(bobId);
  const alicePackageOne = await alice.createKeyPackage();
  const bobPackageOne = await bob.createKeyPackage();
  const alicePackageTwo = await alice.createKeyPackage();
  const bobPackageTwo = await bob.createKeyPackage();
  const aliceSessionPackage = await alice.createKeyPackage('dm:alice-session');

  const restoredAlice = await MlsCryptoDevice.restoreFromSnapshot(aliceId, alice.exportSnapshotForEncryption());
  assert.deepEqual(restoredAlice.getPendingKeyPackage('dm:alice-session'), aliceSessionPackage);

  assert.notDeepEqual(alicePackageOne, alicePackageTwo);
  const bobFingerprint = (await alice.inspectKeyPackage(bobPackageOne)).fingerprint;
  const aliceFingerprint = (await bob.inspectKeyPackage(alicePackageOne)).fingerprint;
  assert.equal((await alice.inspectKeyPackage(bobPackageTwo)).fingerprint, bobFingerprint);
  assert.equal((await bob.inspectKeyPackage(alicePackageTwo)).fingerprint, aliceFingerprint);

  for (const [groupId, aPackage, bPackage] of [
    ['dm:one', alicePackageOne, bobPackageOne],
    ['dm:two', alicePackageTwo, bobPackageTwo],
  ] as const) {
    await alice.pinDeviceKeyPackage(bPackage, bobId, bobFingerprint);
    await bob.pinDeviceKeyPackage(aPackage, aliceId, aliceFingerprint);
    await alice.createGroup(groupId, aPackage);
    const welcome = await alice.addMember(groupId, bPackage);
    await bob.acceptWelcome(groupId, welcome.welcome, bPackage);
    const encrypted = await alice.encrypt(groupId, groupId);
    assert.deepEqual(await bob.process(groupId, encrypted), { kind: 'application', plaintext: groupId });
    await assert.rejects(() => alice.createGroup(`${groupId}:reuse`, aPackage), /one-use local MLS key package/);
  }
});

test('an MLS device removed from a group cannot decrypt a later epoch', async () => {
  const aliceId = { account: 'alice', deviceId: 'laptop' };
  const bobId = { account: 'bob', deviceId: 'phone' };
  const alice = await MlsCryptoDevice.create(aliceId);
  const bob = await MlsCryptoDevice.create(bobId);
  const bobKeyPackage = bob.exportKeyPackage();
  const bobFingerprint = (await alice.inspectKeyPackage(bobKeyPackage)).fingerprint;
  await alice.pinDeviceKeyPackage(bobKeyPackage, bobId, bobFingerprint);
  await alice.createGroup('room:removal-test');
  const invite = await alice.addMember('room:removal-test', bobKeyPackage);
  const aliceKeyPackage = alice.exportKeyPackage();
  const aliceFingerprint = (await bob.inspectKeyPackage(aliceKeyPackage)).fingerprint;
  await bob.pinDeviceKeyPackage(aliceKeyPackage, aliceId, aliceFingerprint);
  await bob.acceptWelcome('room:removal-test', invite.welcome);
  const initialMessage = await alice.encrypt('room:removal-test', 'before removal');
  assert.deepEqual(await bob.process('room:removal-test', initialMessage), {
    kind: 'application', plaintext: 'before removal',
  });

  // Send a single Remove proposal, the case covered by GHSA-gwp3-968w-m7gv.
  const removalCommit = await alice.removeMember('room:removal-test', bobId);
  assert.deepEqual(await bob.process('room:removal-test', removalCommit), { kind: 'state-update' });
  const afterRemoval = await alice.encrypt('room:removal-test', 'after removal');
  await assert.rejects(() => bob.process('room:removal-test', afterRemoval));
});

test('room media keys derive identically from each MLS epoch and rotate on membership changes', async () => {
  const aliceId = { account: 'alice', deviceId: 'laptop' };
  const bobId = { account: 'bob', deviceId: 'phone' };
  const carolId = { account: 'carol', deviceId: 'tablet' };
  const alice = await MlsCryptoDevice.create(aliceId);
  const bob = await MlsCryptoDevice.create(bobId);
  const bobPackage = await bob.createKeyPackage('join-room');
  const bobInfo = await alice.inspectKeyPackage(bobPackage);
  await alice.pinDeviceKeyPackage(bobPackage, bobId, bobInfo.fingerprint);
  await alice.createGroup('room:media-key-test');
  const bobWelcome = await alice.addMember('room:media-key-test', bobPackage);
  const alicePackage = alice.exportKeyPackage();
  const aliceInfo = await bob.inspectKeyPackage(alicePackage);
  await bob.pinDeviceKeyPackage(alicePackage, aliceId, aliceInfo.fingerprint);
  await bob.acceptWelcome('room:media-key-test', bobWelcome.welcome, bobPackage);

  const originalKey = await alice.deriveRoomMediaKey('room:media-key-test');
  const bobKey = await bob.deriveRoomMediaKey('room:media-key-test');
  assert.equal(originalKey.epoch, bobKey.epoch);
  assert.deepEqual(originalKey.key, bobKey.key);

  const carol = await MlsCryptoDevice.create(carolId);
  const carolPackage = await carol.createKeyPackage('join-room');
  const carolInfo = await alice.inspectKeyPackage(carolPackage);
  await alice.pinDeviceKeyPackage(carolPackage, carolId, carolInfo.fingerprint);
  await bob.pinDeviceKeyPackage(carolPackage, carolId, carolInfo.fingerprint);
  const carolWelcome = await alice.addMember('room:media-key-test', carolPackage);
  await bob.process('room:media-key-test', carolWelcome.commit);
  const carolAlicePackage = alice.exportKeyPackage();
  const carolAliceInfo = await carol.inspectKeyPackage(carolAlicePackage);
  await carol.pinDeviceKeyPackage(carolAlicePackage, aliceId, carolAliceInfo.fingerprint);
  const carolBobPackage = bob.exportKeyPackage();
  const carolBobInfo = await carol.inspectKeyPackage(carolBobPackage);
  await carol.pinDeviceKeyPackage(carolBobPackage, bobId, carolBobInfo.fingerprint);
  await carol.acceptWelcome('room:media-key-test', carolWelcome.welcome, carolPackage);

  const rotatedAliceKey = await alice.deriveRoomMediaKey('room:media-key-test');
  const rotatedBobKey = await bob.deriveRoomMediaKey('room:media-key-test');
  const rotatedCarolKey = await carol.deriveRoomMediaKey('room:media-key-test');
  assert.ok(rotatedAliceKey.epoch > originalKey.epoch);
  assert.equal(rotatedAliceKey.epoch, rotatedBobKey.epoch);
  assert.equal(rotatedAliceKey.epoch, rotatedCarolKey.epoch);
  assert.deepEqual(rotatedAliceKey.key, rotatedBobKey.key);
  assert.deepEqual(rotatedAliceKey.key, rotatedCarolKey.key);
  assert.notDeepEqual(rotatedAliceKey.key, originalKey.key);
});
