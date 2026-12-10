import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptAttachment, encryptAttachment } from '../src/crypto/attachments.ts';

test('attachment bytes are opaque until decrypted with the in-message key', async () => {
  const source = new File(['private image bytes'], 'private.png', { type: 'image/png' });
  const encrypted = await encryptAttachment(source);
  const cipherText = new TextDecoder().decode(await encrypted.ciphertext.arrayBuffer());
  assert.equal(cipherText.includes('private image bytes'), false);
  assert.notEqual(encrypted.descriptor.filename, 'encrypted.bin');

  const restored = await decryptAttachment(encrypted.ciphertext, encrypted.descriptor);
  assert.equal(restored.type, 'image/png');
  assert.equal(new TextDecoder().decode(await restored.arrayBuffer()), 'private image bytes');

  const tampered = new Blob([new Uint8Array([...new Uint8Array(await encrypted.ciphertext.arrayBuffer()), 0])]);
  await assert.rejects(() => decryptAttachment(tampered, encrypted.descriptor), /could not be authenticated or decrypted/);
});
