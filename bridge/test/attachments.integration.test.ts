/**
 * attachments.integration.test.ts — End-to-end multi-client integration tests
 * for Phase B–E attachment sharing, authorization, and restart persistence.
 */

import assert from 'assert';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import { ChatWebSocketBridge } from '../src/bridge.js';
import { createTestTlsFiles, type TestTlsFiles } from './tls-fixture.js';

const TCP_PORT = 8096;
const BRIDGE_PORT = 8097;

function findServerExe(): string {
  const serverName = process.platform === 'win32' ? 'chat_server.exe' : 'chat_server';
  const candidates = [
    path.resolve(process.cwd(), 'build', serverName),
    path.resolve(process.cwd(), '..', 'build', serverName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`${serverName} not found in build/`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

class WsClient {
  public ws: WebSocket;
  public messages: Record<string, unknown>[] = [];
  private listeners: ((msg: Record<string, unknown>) => void)[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        this.messages.push(parsed);
        for (const l of this.listeners) l(parsed);
      } catch {
        // ignore
      }
    });
  }

  public waitForOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  public send(obj: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(obj));
  }

  public waitForMessage(
    pred: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5000
  ): Promise<Record<string, unknown>> {
    const existing = this.messages.find(pred);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((l) => l !== onMsg);
        reject(new Error('Timed out waiting for WebSocket message'));
      }, timeoutMs);

      const onMsg = (msg: Record<string, unknown>) => {
        if (pred(msg)) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== onMsg);
          resolve(msg);
        }
      };
      this.listeners.push(onMsg);
    });
  }

  public close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function httpsMultipartUpload(
  port: number,
  token: string,
  fields: Record<string, string>,
  file: { filename: string; mimeType: string; content: Buffer }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const boundary = '----IntegrationBoundary' + crypto.randomUUID().replace(/-/g, '');
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`
    )
  );
  parts.push(file.content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  const payload = Buffer.concat(parts);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/attachments',
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': payload.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function httpsDownload(
  port: number,
  attachmentId: string,
  token?: string
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/attachments/${encodeURIComponent(attachmentId)}`,
        method: 'GET',
        rejectUnauthorized: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function startStack(
  serverExe: string,
  dbFile: string,
  storageDir: string,
  tls: TestTlsFiles
): Promise<{ serverProc: ChildProcess; bridge: ChatWebSocketBridge }> {
  const serverProc = spawn(serverExe, [String(TCP_PORT), dbFile], { stdio: 'ignore' });
  await sleep(600);
  const bridge = new ChatWebSocketBridge({
    bridgeHost: '127.0.0.1',
    bridgePort: BRIDGE_PORT,
    tcpHost: '127.0.0.1',
    tcpPort: TCP_PORT,
    maxPayloadSize: 16 * 1024,
    maxAttachmentBytes: 25 * 1024 * 1024,
    storageDir,
    pingIntervalMs: 30000,
    tlsCertPath: tls.certificate,
    tlsKeyPath: tls.privateKey,
  });
  await bridge.start();
  return { serverProc, bridge };
}

async function stopStack(serverProc: ChildProcess, bridge: ChatWebSocketBridge): Promise<void> {
  await bridge.stop();
  serverProc.kill();
  await sleep(300);
}

async function run(): Promise<void> {
  const serverExe = findServerExe();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oop-cp-e2e-'));
  const dbFile = path.join(tmpDir, 'test.db');
  const storageDir = path.join(tmpDir, 'storage');
  const tls = createTestTlsFiles();

  let stack = await startStack(serverExe, dbFile, storageDir, tls);
  const wsUrl = `wss://127.0.0.1:${BRIDGE_PORT}`;

  try {
    const alice = new WsClient(wsUrl);
    const bob = new WsClient(wsUrl);
    const charlie = new WsClient(wsUrl);
    await Promise.all([alice.waitForOpen(), bob.waitForOpen(), charlie.waitForOpen()]);

    alice.send({ version: 1, type: 'account_register_req', id: 'reg-a', username: 'AliceE2E', password: 'Password123!' });
    bob.send({ version: 1, type: 'account_register_req', id: 'reg-b', username: 'BobE2E', password: 'Password123!' });
    charlie.send({ version: 1, type: 'account_register_req', id: 'reg-c', username: 'CharlieE2E', password: 'Password123!' });

    const [ackA, ackB, ackC] = await Promise.all([
      alice.waitForMessage((m) => m.type === 'account_register_ack'),
      bob.waitForMessage((m) => m.type === 'account_register_ack'),
      charlie.waitForMessage((m) => m.type === 'account_register_ack'),
    ]);

    const tokenA = ackA.auth_token as string;
    const tokenB = ackB.auth_token as string;
    const tokenC = ackC.auth_token as string;
    assert(tokenA && tokenB && tokenC, 'All users should receive auth tokens');

    // 1. Public image attachment
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    const pubUpload = await httpsMultipartUpload(BRIDGE_PORT, tokenA, { conversation_type: 'public' }, {
      filename: 'public_pic.png',
      mimeType: 'image/png',
      content: pngBytes,
    });
    assert.strictEqual(pubUpload.status, 201);
    const pubAtt = pubUpload.body;

    alice.send({ version: 1, type: 'msg_send', id: 'pub-1', content: 'Look at this photo', to: '', room: '', attachment: pubAtt });
    await alice.waitForMessage((m) => m.type === 'msg_ack' && m.id === 'pub-1');
    const bobPub = await bob.waitForMessage((m) => m.type === 'msg_broadcast' && m.from === 'AliceE2E');
    assert.strictEqual((bobPub.attachment as Record<string, unknown>).attachment_id, pubAtt.attachment_id);

    const bobPubDl = await httpsDownload(BRIDGE_PORT, pubAtt.attachment_id as string, tokenB);
    assert.strictEqual(bobPubDl.status, 200);
    assert.deepStrictEqual(bobPubDl.body, pngBytes);

    // 2. Unauthenticated download rejected
    const unauthDl = await httpsDownload(BRIDGE_PORT, pubAtt.attachment_id as string);
    assert.strictEqual(unauthDl.status, 401);

    // 3. Private DM JPEG attachment (Charlie must be 403 Forbidden)
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const dmUpload = await httpsMultipartUpload(BRIDGE_PORT, tokenA, {
      conversation_type: 'direct', target_user: 'BobE2E', encrypted: 'true',
    }, {
      filename: 'encrypted.bin',
      mimeType: 'application/octet-stream',
      content: jpgBytes,
    });
    assert.strictEqual(dmUpload.status, 201);
    const dmAtt = dmUpload.body;

    alice.send({ version: 1, type: 'msg_direct_req', id: 'dm-1', to: 'BobE2E', content: 'MLS1:ZmlsZQ==', attachment: dmAtt });
    await alice.waitForMessage((m) => m.type === 'msg_direct_ack' && m.id === 'dm-1');
    const bobDm = await bob.waitForMessage((m) => m.type === 'msg_direct' && m.from === 'AliceE2E');
    assert.strictEqual((bobDm.attachment as Record<string, unknown>).attachment_id, dmAtt.attachment_id);

    const bobDmDl = await httpsDownload(BRIDGE_PORT, dmAtt.attachment_id as string, tokenB);
    assert.strictEqual(bobDmDl.status, 200);
    const charlieDmDl = await httpsDownload(BRIDGE_PORT, dmAtt.attachment_id as string, tokenC);
    assert.strictEqual(charlieDmDl.status, 403, 'Charlie must not access Alice->Bob DM attachment');

    // 3b. Encrypted attachment upload exposes only a generic ciphertext record.
    const opaqueCiphertext = Buffer.from([0x4d, 0x5a, 0x8f, 0x10, 0x44, 0xa1, 0x02, 0x7c, 0x91]);
    const encryptedDmUpload = await httpsMultipartUpload(BRIDGE_PORT, tokenA, {
      conversation_type: 'direct', target_user: 'BobE2E', encrypted: 'true',
    }, {
      filename: 'private-family-video.mp4', mimeType: 'application/octet-stream', content: opaqueCiphertext,
    });
    assert.strictEqual(encryptedDmUpload.status, 201);
    assert.strictEqual(encryptedDmUpload.body.filename, 'encrypted.bin');
    assert.strictEqual(encryptedDmUpload.body.mime_type, 'application/octet-stream');
    assert.strictEqual(encryptedDmUpload.body.category, 'other');
    alice.send({ version: 1, type: 'msg_direct_req', id: 'dm-encrypted-attachment', to: 'BobE2E',
      content: 'MLS1:opaque-ciphertext', attachment: encryptedDmUpload.body });
    await alice.waitForMessage((m) => m.type === 'msg_direct_ack' && m.id === 'dm-encrypted-attachment');
    const bobEncryptedDm = await bob.waitForMessage((m) => m.type === 'msg_direct' && m.msg_id !== bobDm.msg_id &&
      (m.attachment as Record<string, unknown> | undefined)?.attachment_id === encryptedDmUpload.body.attachment_id);
    assert.strictEqual(bobEncryptedDm.content, 'MLS1:opaque-ciphertext');
    const encryptedBobDownload = await httpsDownload(BRIDGE_PORT, encryptedDmUpload.body.attachment_id as string, tokenB);
    assert.strictEqual(encryptedBobDownload.status, 200);
    assert.deepStrictEqual(encryptedBobDownload.body, opaqueCiphertext);
    const encryptedCharlieDownload = await httpsDownload(BRIDGE_PORT, encryptedDmUpload.body.attachment_id as string, tokenC);
    assert.strictEqual(encryptedCharlieDownload.status, 403);

    // 4. Room MP4 video + PDF attachment (Charlie not in room -> 403)
    alice.send({ version: 1, type: 'room_create_req', id: 'rc-1', room: 'media-room' });
    await alice.waitForMessage((m) => m.type === 'room_create_resp');
    bob.send({ version: 1, type: 'room_join_req', id: 'rj-1', room: 'media-room' });
    await bob.waitForMessage((m) => m.type === 'room_join_resp');

    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const roomUpload = await httpsMultipartUpload(BRIDGE_PORT, tokenA, {
      conversation_type: 'room', room_name: 'media-room', encrypted: 'true',
    }, {
      filename: 'encrypted.bin',
      mimeType: 'application/octet-stream',
      content: mp4Bytes,
    });
    assert.strictEqual(roomUpload.status, 201);
    const roomAtt = roomUpload.body;

    alice.send({ version: 1, type: 'room_msg_req', id: 'rm-1', room: 'media-room', content: 'MLS1:ZmlsZQ==', attachment: roomAtt });
    await alice.waitForMessage((m) => m.type === 'room_msg_ack' && m.id === 'rm-1');
    await bob.waitForMessage((m) => m.type === 'room_msg' && m.room === 'media-room');

    const bobRoomDl = await httpsDownload(BRIDGE_PORT, roomAtt.attachment_id as string, tokenB);
    assert.strictEqual(bobRoomDl.status, 200);
    const charlieRoomDl = await httpsDownload(BRIDGE_PORT, roomAtt.attachment_id as string, tokenC);
    assert.strictEqual(charlieRoomDl.status, 403, 'Non-member Charlie must not access room attachment');

    // 4b. Recorded WebM video (MediaRecorder format with codecs parameter) in public chat
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
    const webmUpload = await httpsMultipartUpload(BRIDGE_PORT, tokenA, { conversation_type: 'public' }, {
      filename: 'video-recorded.webm',
      mimeType: 'video/webm;codecs=vp8,opus',
      content: webmBytes,
    });
    assert.strictEqual(webmUpload.status, 201, 'MediaRecorder WebM upload should succeed');
    const webmAtt = webmUpload.body;
    assert.strictEqual(webmAtt.category, 'videos');
    assert.strictEqual(webmAtt.mime_type, 'video/webm');

    alice.send({ version: 1, type: 'msg_send', id: 'pub-webm', content: 'Recorded video clip', to: '', room: '', attachment: webmAtt });
    await alice.waitForMessage((m) => m.type === 'msg_ack' && m.id === 'pub-webm');
    await bob.waitForMessage((m) => m.type === 'msg_broadcast' && m.content === 'Recorded video clip');

    alice.close();
    bob.close();
    charlie.close();

    // 5. Restart server & bridge and verify history + attachment downloads still work
    await stopStack(stack.serverProc, stack.bridge);
    stack = await startStack(serverExe, dbFile, storageDir, tls);

    const bob2 = new WsClient(wsUrl);
    await bob2.waitForOpen();
    bob2.send({ version: 1, type: 'login_req', id: 'log-b', username: 'BobE2E', password: 'Password123!' });
    const loginAckB = await bob2.waitForMessage((m) => m.type === 'login_ack');
    const tokenB2 = loginAckB.auth_token as string;
    assert(tokenB2, 'Bob should get fresh auth_token after server restart');

    bob2.send({ version: 1, type: 'history_req', id: 'hist-pub', conversation_type: 'public', limit: 10 });
    const histPub = await bob2.waitForMessage((m) => m.type === 'history_resp' && m.id === 'hist-pub');
    const histMsgs = histPub.messages as Array<Record<string, unknown>>;
    assert(histMsgs.length >= 1 && (histMsgs[0].attachment as Record<string, unknown>).attachment_id === pubAtt.attachment_id);

    const bobAfterRestartDl = await httpsDownload(BRIDGE_PORT, pubAtt.attachment_id as string, tokenB2);
    assert.strictEqual(bobAfterRestartDl.status, 200);
    assert.deepStrictEqual(bobAfterRestartDl.body, pngBytes);

    const bobWebmRestartDl = await httpsDownload(BRIDGE_PORT, webmAtt.attachment_id as string, tokenB2);
    assert.strictEqual(bobWebmRestartDl.status, 200);
    assert.deepStrictEqual(bobWebmRestartDl.body, webmBytes);

    bob2.close();
    console.log('[PASS] All Phase E multi-client attachment integration tests passed!');
  } finally {
    await stopStack(stack.serverProc, stack.bridge);
    tls.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
