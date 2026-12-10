import type { AttachmentCategory } from '../types';

export interface EncryptedAttachmentDescriptor {
  version: 1;
  key: string;
  iv: string;
  filename: string;
  mime_type: string;
  category: AttachmentCategory;
  size_bytes: number;
}

export interface EncryptedAttachmentBlob {
  ciphertext: Blob;
  descriptor: EncryptedAttachmentDescriptor;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function categoryFor(mimeType: string): AttachmentCategory {
  if (mimeType.startsWith('image/')) return 'images';
  if (mimeType.startsWith('video/')) return 'videos';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType === 'application/pdf' || mimeType.startsWith('text/')) return 'documents';
  return 'other';
}

export async function encryptAttachment(file: File): Promise<EncryptedAttachmentBlob> {
  if (!globalThis.crypto?.subtle) throw new Error('This browser does not support encrypted attachments');
  if (file.size === 0) throw new Error('Cannot encrypt an empty attachment');
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer }, key, await file.arrayBuffer());
  return {
    ciphertext: new Blob([ciphertext], { type: 'application/octet-stream' }),
    descriptor: {
      version: 1,
      key: toBase64(rawKey),
      iv: toBase64(iv),
      filename: file.name,
      mime_type: file.type || 'application/octet-stream',
      category: categoryFor(file.type),
      size_bytes: file.size,
    },
  };
}

export async function decryptAttachment(ciphertext: Blob, descriptor: EncryptedAttachmentDescriptor): Promise<Blob> {
  if (descriptor.version !== 1 || !descriptor.filename || !descriptor.mime_type || descriptor.size_bytes < 0) {
    throw new Error('Encrypted attachment metadata is invalid');
  }
  const rawKey = fromBase64(descriptor.key);
  const iv = fromBase64(descriptor.iv);
  if (rawKey.byteLength !== 32 || iv.byteLength !== 12) throw new Error('Encrypted attachment key data is invalid');
  try {
    const key = await crypto.subtle.importKey('raw', rawKey.slice().buffer as ArrayBuffer, 'AES-GCM', false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv.slice().buffer as ArrayBuffer }, key, await ciphertext.arrayBuffer(),
    );
    if (plaintext.byteLength !== descriptor.size_bytes) throw new Error('Attachment size does not match encrypted metadata');
    return new Blob([plaintext], { type: descriptor.mime_type });
  } catch (error) {
    throw new Error(`Encrypted attachment could not be authenticated or decrypted${error instanceof Error ? `: ${error.message}` : ''}`);
  }
}
