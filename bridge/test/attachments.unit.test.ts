/**
 * attachments.unit.test.ts - Unit tests for Phase B auth tokens and HTTP attachment service.
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { AuthSessionStore } from '../src/auth.js';
import { AttachmentService } from '../src/attachments.js';

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyChunks: Buffer[];
  headersSent: boolean;
  writeHead: (code: number, hdrs?: Record<string, string>) => MockResponse;
  setHeader: (name: string, val: string) => void;
  end: (chunk?: string | Buffer) => void;
  write: (chunk: string | Buffer) => boolean;
  on: () => MockResponse;
  once: () => MockResponse;
  emit: () => boolean;
  destroy: () => void;
}

function createMockResponse(): MockResponse & { getBodyText: () => string; getBodyBuffer: () => Buffer } {
  const res: MockResponse = {
    statusCode: 200,
    headers: {},
    bodyChunks: [],
    headersSent: false,
    writeHead(code: number, hdrs?: Record<string, string>) {
      this.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          this.headers[k.toLowerCase()] = v;
        }
      }
      this.headersSent = true;
      return this;
    },
    setHeader(name: string, val: string) {
      this.headers[name.toLowerCase()] = val;
    },
    write(chunk: string | Buffer) {
      this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      this.headersSent = true;
    },
    on() { return this; },
    once() { return this; },
    emit() { return true; },
    destroy() {},
  };
  return Object.assign(res, {
    getBodyText: () => Buffer.concat(res.bodyChunks).toString('utf8'),
    getBodyBuffer: () => Buffer.concat(res.bodyChunks),
  });
}

function createMultipartRequest(
  boundary: string,
  fields: Record<string, string>,
  file?: { filename: string; mimeType: string; content: Buffer },
  truncateAtBytes?: number
): IncomingMessage {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8'
      )
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(file.content);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  let fullBody = Buffer.concat(parts);
  if (truncateAtBytes !== undefined) {
    fullBody = fullBody.subarray(0, truncateAtBytes);
  }

  const stream = new Readable({
    read() {
      this.push(fullBody);
      this.push(null);
    },
  });

  return Object.assign(stream, {
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(fullBody.length),
    },
  }) as unknown as IncomingMessage;
}

async function runTests(): Promise<void> {
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'oop-cp-att-test-'));
  try {
    // 1. Auth token issuance, verification, and revocation
    const auth = new AuthSessionStore();
    const aliceToken = auth.issueToken(1, 'alice', 'ws-1');
    const bobToken = auth.issueToken(2, 'bob', 'ws-2');
    const charlieToken = auth.issueToken(3, 'charlie', 'ws-3');

    const aliceId = auth.verifyBearerHeader(`Bearer ${aliceToken}`);
    assert(aliceId && aliceId.userId === 1 && aliceId.username === 'alice', 'Alice token should verify');
    assert.strictEqual(auth.verifyBearerHeader('Bearer invalid-token'), null, 'Invalid token must fail');
    assert.strictEqual(auth.verifyBearerHeader(undefined), null, 'Missing token must fail');

    const svc = new AttachmentService(tmpStorage, 1024 * 1024); // 1 MiB for fast unit test
    for (const dir of ['images', 'videos', 'audio', 'documents', 'other']) {
      assert(fs.existsSync(path.join(tmpStorage, dir)), `Expected storage subfolder ${dir}`);
    }

    // 2. Upload valid PNG image to public chat
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const uploadReq = createMultipartRequest('----TestBoundary1', { conversation_type: 'public' }, {
      filename: '../../etc/photo.png',
      mimeType: 'image/png',
      content: pngBytes,
    });
    const uploadRes = createMockResponse();
    await svc.handleUpload(uploadReq, uploadRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(uploadRes.statusCode, 201, `Expected 201, got ${uploadRes.statusCode}: ${uploadRes.getBodyText()}`);
    const meta = JSON.parse(uploadRes.getBodyText());
    assert.strictEqual(meta.filename, 'photo.png', 'Filename should be sanitized');
    assert.strictEqual(meta.category, 'images');
    assert.strictEqual(meta.size_bytes, pngBytes.length);
    assert.strictEqual((meta as Record<string, unknown>).storageRelPath, undefined, 'Internal path must not be exposed');

    // 3. Upload private DM PDF and verify authorization (Alice & Bob allowed, Charlie forbidden)
    const pdfBytes = Buffer.from('%PDF-1.4\n%test\n', 'ascii');
    const dmReq = createMultipartRequest('----TestBoundary2', {
      conversation_type: 'direct',
      target_user: 'bob',
      encrypted: 'true',
    }, {
      filename: 'encrypted.bin',
      mimeType: 'application/octet-stream',
      content: pdfBytes,
    });
    const dmRes = createMockResponse();
    await svc.handleUpload(dmReq, dmRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(dmRes.statusCode, 201);
    const dmMeta = JSON.parse(dmRes.getBodyText());

    const plaintextDmReq = createMultipartRequest('----TestBoundary2a', {
      conversation_type: 'direct', target_user: 'bob',
    }, { filename: 'private.pdf', mimeType: 'application/pdf', content: pdfBytes });
    const plaintextDmRes = createMockResponse();
    await svc.handleUpload(plaintextDmReq, plaintextDmRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(plaintextDmRes.statusCode, 400, 'Plaintext DM attachment must be rejected');

    const plaintextRoomReq = createMultipartRequest('----TestBoundary2ar', {
      conversation_type: 'room', room_name: 'private-room',
    }, { filename: 'private.mp4', mimeType: 'video/mp4', content: pdfBytes });
    const plaintextRoomRes = createMockResponse();
    await svc.handleUpload(plaintextRoomReq, plaintextRoomRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(plaintextRoomRes.statusCode, 400, 'Plaintext room attachment must be rejected');

    const bobId = auth.verifyBearerHeader(`Bearer ${bobToken}`)!;
    const charlieId = auth.verifyBearerHeader(`Bearer ${charlieToken}`)!;

    const dlCharlie = createMockResponse();
    await svc.handleDownload(
      new Readable({ read() {} }) as unknown as IncomingMessage,
      dlCharlie as unknown as ServerResponse,
      charlieId,
      dmMeta.attachment_id,
      false
    );
    assert.strictEqual(dlCharlie.statusCode, 403, 'Unauthorized user must be rejected with 403');

    const dlBob = createMockResponse();
    await svc.handleDownload(
      new Readable({ read() {} }) as unknown as IncomingMessage,
      dlBob as unknown as ServerResponse,
      bobId,
      dmMeta.attachment_id,
      false
    );
    assert.strictEqual(dlBob.statusCode, 200, 'Recipient must be able to download DM attachment');
    assert.strictEqual(dlBob.headers['x-content-type-options'], 'nosniff');

    // 3b. Encrypted private upload stores opaque bytes and generic metadata only.
    const cipherBytes = Buffer.from('MZ ciphertext; original name and MIME type must stay private', 'ascii');
    const encryptedReq = createMultipartRequest('----TestBoundary2b', {
      conversation_type: 'direct',
      target_user: 'bob',
      encrypted: 'true',
    }, {
      filename: 'private-video-secret-name.mp4',
      mimeType: 'application/octet-stream',
      content: cipherBytes,
    });
    const encryptedRes = createMockResponse();
    await svc.handleUpload(encryptedReq, encryptedRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(encryptedRes.statusCode, 201, `Encrypted upload should accept opaque bytes: ${encryptedRes.getBodyText()}`);
    const encryptedMeta = JSON.parse(encryptedRes.getBodyText());
    assert.strictEqual(encryptedMeta.filename, 'encrypted.bin', 'Original filename must not reach server metadata');
    assert.strictEqual(encryptedMeta.mime_type, 'application/octet-stream');
    assert.strictEqual(encryptedMeta.category, 'other');
    assert.strictEqual(encryptedMeta.size_bytes, cipherBytes.length);

    const encryptedDownload = createMockResponse();
    await svc.handleDownload(
      new Readable({ read() {} }) as unknown as IncomingMessage,
      encryptedDownload as unknown as ServerResponse,
      bobId,
      encryptedMeta.attachment_id,
      false,
    );
    assert.strictEqual(encryptedDownload.statusCode, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(encryptedDownload.getBodyBuffer(), cipherBytes, 'The server must return only the uploaded ciphertext bytes');

    const publicEncryptedReq = createMultipartRequest('----TestBoundary2c', {
      conversation_type: 'public', encrypted: 'true',
    }, { filename: 'encrypted.bin', mimeType: 'application/octet-stream', content: cipherBytes });
    const publicEncryptedRes = createMockResponse();
    await svc.handleUpload(publicEncryptedReq, publicEncryptedRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(publicEncryptedRes.statusCode, 400, 'Encrypted upload without a private scope must be rejected');

    // 4. Reject oversized file (> 1 MiB configured limit)
    const bigBytes = Buffer.alloc(1024 * 1024 + 512, 0x41);
    const bigReq = createMultipartRequest('----TestBoundary3', { conversation_type: 'public' }, {
      filename: 'too_big.txt',
      mimeType: 'text/plain',
      content: bigBytes,
    });
    const bigRes = createMockResponse();
    await svc.handleUpload(bigReq, bigRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(bigRes.statusCode, 413, 'Oversized upload must return 413');

    // 5. Reject disguised executable (.png with MZ header) and blocked .exe/.svg
    const exeBytes = Buffer.from('MZ\x90\x00disguised', 'ascii');
    const exeReq = createMultipartRequest('----TestBoundary4', { conversation_type: 'public' }, {
      filename: 'fake.png',
      mimeType: 'image/png',
      content: exeBytes,
    });
    const exeRes = createMockResponse();
    await svc.handleUpload(exeReq, exeRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(exeRes.statusCode, 415, 'Disguised executable must be rejected');

    // 6. Incomplete upload cleanup
    const partialReq = createMultipartRequest('----TestBoundary5', { conversation_type: 'public' }, {
      filename: 'partial.png',
      mimeType: 'image/png',
      content: pngBytes,
    }, 80);
    const partialRes = createMockResponse();
    await svc.handleUpload(partialReq, partialRes as unknown as ServerResponse, aliceId!);
    assert.strictEqual(partialRes.statusCode, 400, 'Incomplete upload must return 400');
    const tmpRemaining = fs.readdirSync(path.join(tmpStorage, '.tmp'));
    assert.strictEqual(tmpRemaining.length, 0, 'Incomplete upload temp files must be cleaned up');

    // 7. Revoke session token
    auth.revokeByWsSession('ws-1');
    assert.strictEqual(auth.verifyBearerHeader(`Bearer ${aliceToken}`), null, 'Revoked token must be rejected');

    console.log('[PASS] All Phase B attachment unit tests passed!');
  } finally {
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
