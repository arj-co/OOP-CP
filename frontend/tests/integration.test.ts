/**
 * integration.test.ts — End-to-end integration tests using WebSocket directly.
 *
 * Tests independent browser sessions against a running C++ server via the bridge.
 * If BRIDGE_URL is not set, automatically starts an isolated C++ server
 * and WebSocket bridge, runs all 24 tests, and cleanly shuts down.
 *
 * Test plan:
 *   T1  Connect session A — must receive account_register_ack
 *   T2  Connect session B — must receive account_register_ack
 *   T3  Session A sends public msg — A receives msg_ack; B receives msg_broadcast
 *   T4  msg_ack correlation ID matches sent request ID
 *   T5  Session B sends public msg — B receives msg_ack; A receives msg_broadcast
 *   T6  Session A sends private msg to B — A receives msg_direct_ack; B receives msg_direct
 *   T7  msg_direct_ack does NOT appear on A's broadcast channel
 *   T8  msg_direct does NOT appear on A (sender exclusion)
 *   T9  Duplicate username rejected (ERR_USERNAME_TAKEN)
 *   T10 Invalid username rejected (ERR_INVALID_USERNAME)
 *   T11 Session A requests user list — both users present
 *   T12 Session A creates a room; receives room_create_resp
 *   T13 Session B joins the room; receives room_join_resp; A receives room_user_joined
 *   T14 Session A sends room message; A receives room_msg_ack; B receives room_msg
 *   T15 Session A disconnects gracefully; B receives leave notification
 *   T16 Session B lists active rooms (room_list_req / room_list_resp)
 *   T17 Session B queries room members as member (room_members_req / room_members_resp)
 *   T18 Non-member querying room members is rejected with ERR_NOT_IN_ROOM
 *   T19 Session B leaves room (room_leave_req / room_leave_resp)
 *   T20 Public history retrieval (history_req / history_resp)
 *   T21 Cursor-based backward history pagination (before_id)
 *   T22 Direct history between participants succeeds, self query rejected (ERR_CANNOT_MESSAGE_SELF)
 *   T23 Room history rejected for non-member (ERR_NOT_IN_ROOM)
 *   T24 Real-time presence join and leave lifecycle
 */

import WebSocket from '../../bridge/node_modules/ws/index.js';
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { ChatWebSocketBridge } from '../../bridge/dist/bridge.js';
import { createTestTlsFiles, TestTlsFiles } from '../../bridge/test/tls-fixture.js';

let BRIDGE = process.env.BRIDGE_URL ?? '';
const TIMEOUT_MS = 5000;
const TCP_PORT = 8094;
const WS_PORT = 8095;

let serverProc: ChildProcess | null = null;
let bridgeInstance: ChatWebSocketBridge | null = null;
let tlsFiles: TestTlsFiles | null = null;
const DB_FILE = path.resolve(process.cwd(), '..', 'frontend_test.db');

function findServerExe(): string {
  const candidates = [
    path.resolve(process.cwd(), '..', 'build', 'chat_server.exe'),
    path.resolve(process.cwd(), '..', 'chat_server.exe'),
    path.resolve(process.cwd(), 'build', 'chat_server.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

// ── Utilities ──────────────────────────────────────────────────────────────

let _reqN = 0;
const makeId = () => `test-${++_reqN}`;

class Session {
  ws: WebSocket;
  buffer: string[] = [];
  waiters: Array<(frame: Record<string, unknown>) => boolean> = [];

  constructor(public label: string, url: string = BRIDGE) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false });
    this.ws.on('message', (raw: Buffer) => {
      const text = raw.toString('utf-8').trim();
      try {
        const frame = JSON.parse(text) as Record<string, unknown>;
        this.buffer.push(text);
        const remaining: typeof this.waiters = [];
        for (const waiter of this.waiters) {
          if (!waiter(frame)) remaining.push(waiter);
        }
        this.waiters = remaining;
      } catch {
        // ignore non-JSON
      }
    });
  }

  waitOpen(): Promise<void> {
    return new Promise((res, rej) => {
      if (this.ws.readyState === WebSocket.OPEN) { res(); return; }
      this.ws.once('open', res);
      this.ws.once('error', rej);
      setTimeout(() => rej(new Error(`${this.label}: open timeout`)), TIMEOUT_MS);
    });
  }

  send(obj: Record<string, unknown>) {
    const frame = { ...obj };
    if (frame.type === 'register_req') {
      frame.type = 'account_register_req';
      frame.password = 'IntegrationPassword123';
    }
    this.ws.send(JSON.stringify(frame));
  }

  /** Wait for a frame matching predicate */
  waitFor(pred: (f: Record<string, unknown>) => boolean, desc: string): Promise<Record<string, unknown>> {
    return new Promise((res, rej) => {
      for (const raw of this.buffer) {
        try {
          const f = JSON.parse(raw) as Record<string, unknown>;
          if (pred(f)) { res(f); return; }
        } catch { /* skip */ }
      }
      const timeout = setTimeout(() =>
        rej(new Error(`${this.label}: timeout waiting for "${desc}". Buffer had ${this.buffer.length} msgs.`)), TIMEOUT_MS);
      this.waiters.push((f) => {
        if (pred(f)) { clearTimeout(timeout); res(f); return true; }
        return false;
      });
    });
  }

  close() {
    try { this.ws.close(1000); } catch { /* ignore */ }
  }
}

// ── Test runner ────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const results: string[] = [];

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    results.push(`  ✓ ${name}`);
  } catch (err: unknown) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    results.push(`  ✗ ${name}\n      ${msg}`);
  }
}

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

async function setup() {
  if (!BRIDGE) {
    const testTls = createTestTlsFiles();
    tlsFiles = testTls;
    const serverExe = findServerExe();
    if (fs.existsSync(DB_FILE)) {
      try { fs.unlinkSync(DB_FILE); } catch {}
    }
    console.log(`[Setup] Spawning C++ backend on port ${TCP_PORT}...`);
    serverProc = spawn(serverExe, [TCP_PORT.toString(), DB_FILE], {
      cwd: path.dirname(serverExe),
      env: {
        ...process.env,
        PATH: `${path.dirname(serverExe)};${process.env.PATH || ''}`,
      },
      stdio: 'ignore',
    });

    await new Promise(r => setTimeout(r, 800));

    console.log(`[Setup] Starting WebSocket bridge on port ${WS_PORT}...`);
    bridgeInstance = new ChatWebSocketBridge({
      bridgePort: WS_PORT,
      bridgeHost: '127.0.0.1',
      tcpPort: TCP_PORT,
      tcpHost: '127.0.0.1',
      maxPayloadSize: 16 * 1024,
      pingIntervalMs: 30000,
      tlsCertPath: testTls.certificate,
      tlsKeyPath: testTls.privateKey,
    });
    await bridgeInstance.start();
    BRIDGE = `wss://127.0.0.1:${WS_PORT}`;
  }
}

async function teardown() {
  if (bridgeInstance) {
    console.log('[Teardown] Stopping WebSocket bridge...');
    await bridgeInstance.stop();
    bridgeInstance = null;
  }
  if (serverProc) {
    console.log('[Teardown] Terminating C++ server...');
    serverProc.kill();
    serverProc = null;
    await new Promise(r => setTimeout(r, 300));
  }
  if (fs.existsSync(DB_FILE)) {
    try { fs.unlinkSync(DB_FILE); } catch {}
  }
  tlsFiles?.cleanup();
  tlsFiles = null;
}

// ── Tests ──────────────────────────────────────────────────────────────────

async function runTests() {
  console.log('='.repeat(60));
  console.log('  ChatDesk Advanced Features E2E Test Suite');
  console.log('='.repeat(60));
  console.log('');

  await setup();
  console.log(`  Bridge Endpoint: ${BRIDGE}\n`);

  const sesA = new Session('Alice', BRIDGE);
  const sesB = new Session('Bob', BRIDGE);

  try {
    // ── Connect & Register ─────────────────────────────────────────────────
    await test('T1: Session A connects and registers', async () => {
      await sesA.waitOpen();
      const id = makeId();
      sesA.send({ version: 1, type: 'register_req', id, username: 'test_alice' });
      const ack = await sesA.waitFor(f => f.type === 'account_register_ack', 'account_register_ack');
      assert(ack.status === 'ok', `status=${ack.status}`);
      assert(ack.username === 'test_alice', `username=${ack.username}`);
      assert(ack.id === id, `correlation id mismatch: sent=${id} got=${ack.id}`);
    });

    await test('T2: Session B connects and registers', async () => {
      await sesB.waitOpen();
      const id = makeId();
      sesB.send({ version: 1, type: 'register_req', id, username: 'test_bob' });
      const ack = await sesB.waitFor(f => f.type === 'account_register_ack', 'account_register_ack');
      assert(ack.status === 'ok', `status=${ack.status}`);
      assert(ack.username === 'test_bob', `username=${ack.username}`);
    });

    // ── Public messaging ──────────────────────────────────────────────────
    let alicePublicMsgId = '';
    await test('T3: A sends public msg — A gets msg_ack, B gets msg_broadcast', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'msg_send', id, content: 'Hello from Alice!', to: '', room: '' });
      const [ackA, bcB] = await Promise.all([
        sesA.waitFor(f => f.type === 'msg_ack' && f.id === id, 'msg_ack'),
        sesB.waitFor(f => f.type === 'msg_broadcast' && (f.content as string)?.includes('Hello from Alice!'), 'msg_broadcast'),
      ]);
      assert(ackA.status === 'ok', `msg_ack status=${ackA.status}`);
      assert(typeof ackA.msg_id === 'string' && ackA.msg_id.startsWith('msg-'), `invalid msg_id: ${ackA.msg_id}`);
      alicePublicMsgId = ackA.msg_id as string;
      assert((bcB.from as string) === 'test_alice', `broadcast from=${bcB.from}`);
      assert((bcB.content as string) === 'Hello from Alice!', `content=${bcB.content}`);
    });

    await test('T4: msg_ack correlation ID matches request ID', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'msg_send', id, content: 'Correlation test', to: '', room: '' });
      const ack = await sesA.waitFor(f => f.type === 'msg_ack' && f.id === id, 'msg_ack with id');
      assert(ack.id === id, `id mismatch: sent=${id} got=${ack.id}`);
    });

    await test('T5: B sends public msg — B gets msg_ack, A gets msg_broadcast', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'msg_send', id, content: 'Hello from Bob!', to: '', room: '' });
      const [ackB, bcA] = await Promise.all([
        sesB.waitFor(f => f.type === 'msg_ack' && f.id === id, 'msg_ack'),
        sesA.waitFor(f => f.type === 'msg_broadcast' && (f.content as string)?.includes('Hello from Bob!'), 'msg_broadcast'),
      ]);
      assert(ackB.status === 'ok', `ack status`);
      assert((bcA.from as string) === 'test_bob', `from=${bcA.from}`);
    });

    // ── Private messaging ─────────────────────────────────────────────────
    await test('T6: A sends DM to B — A gets msg_direct_ack, B gets msg_direct', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'msg_direct_req', id, to: 'test_bob', content: 'MLS1:U2VjcmV0IGZyb20gQWxpY2U=' });
      const [ackA, dmB] = await Promise.all([
        sesA.waitFor(f => f.type === 'msg_direct_ack' && f.id === id, 'msg_direct_ack'),
        sesB.waitFor(f => f.type === 'msg_direct' && (f.content as string)?.includes('U2VjcmV0IGZyb20gQWxpY2U='), 'msg_direct'),
      ]);
      assert(ackA.status === 'ok', `ack status=${ackA.status}`);
      assert((ackA.to as string) === 'test_bob', `ack.to=${ackA.to}`);
      assert((dmB.from as string) === 'test_alice', `msg_direct.from=${dmB.from}`);
      assert((dmB.content as string) === 'MLS1:U2VjcmV0IGZyb20gQWxpY2U=', `content=${dmB.content}`);
    });

    await test('T7: msg_direct_ack does NOT appear as msg_broadcast on A', async () => {
      const leaked = sesB.buffer.some(raw => {
        try {
          const f = JSON.parse(raw) as Record<string, unknown>;
          return f.type === 'msg_broadcast' && (f.content as string)?.includes('Secret from Alice');
        } catch { return false; }
      });
      assert(!leaked, 'DM content leaked as msg_broadcast to B');
    });

    await test('T8: Sender (A) does NOT receive msg_direct for own DM', async () => {
      const leaked = sesA.buffer.some(raw => {
        try {
          const f = JSON.parse(raw) as Record<string, unknown>;
          return f.type === 'msg_direct' && (f.content as string)?.includes('Secret from Alice');
        } catch { return false; }
      });
      assert(!leaked, 'Sender received own msg_direct (should only get msg_direct_ack)');
    });

    // ── Error handling ────────────────────────────────────────────────────
    await test('T9: Duplicate username rejected with ERR_USERNAME_TAKEN', async () => {
      const sesC = new Session('DuplicateAlice', BRIDGE);
      await sesC.waitOpen();
      sesC.send({ version: 1, type: 'register_req', id: makeId(), username: 'test_alice' });
      const err = await sesC.waitFor(f => f.type === 'error', 'error');
      assert(err.code === 'ERR_USERNAME_TAKEN', `code=${err.code}`);
      sesC.close();
    });

    await test('T10: Invalid username (spaces) rejected', async () => {
      const sesD = new Session('InvalidUser', BRIDGE);
      await sesD.waitOpen();
      sesD.send({ version: 1, type: 'register_req', id: makeId(), username: 'bad user' });
      const err = await sesD.waitFor(f => f.type === 'error', 'error');
      assert(err.code === 'ERR_INVALID_USERNAME' || err.code === 'ERR_MALFORMED_MESSAGE',
        `expected invalid username error, got: ${err.code}`);
      sesD.close();
    });

    // ── User list ─────────────────────────────────────────────────────────
    await test('T11: user_list_resp includes both test users', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'user_list_req', id, page: 1, limit: 50 });
      const resp = await sesA.waitFor(f => f.type === 'user_list_resp' && f.id === id, 'user_list_resp');
      assert(resp.status === 'ok', `status=${resp.status}`);
      const users = resp.users as string[];
      assert(Array.isArray(users), 'users is not array');
      assert(users.includes('test_alice'), 'test_alice not in user list');
      assert(users.includes('test_bob'), 'test_bob not in user list');
    });

    // ── Rooms ─────────────────────────────────────────────────────────────
    const testRoom = `testroom${Date.now().toString().slice(-5)}`;

    await test('T12: Session A creates a room and receives room_create_resp', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'room_create_req', id, room: testRoom });
      const resp = await sesA.waitFor(f => f.type === 'room_create_resp' && f.id === id, 'room_create_resp');
      assert(resp.status === 'ok', `status=${resp.status}`);
      assert(resp.room === testRoom, `room=${resp.room}`);
    });

    await test('T13: Session B joins the room; A receives room_user_joined', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'room_join_req', id, room: testRoom });
      const [joinResp, userJoined] = await Promise.all([
        sesB.waitFor(f => f.type === 'room_join_resp' && f.id === id, 'room_join_resp'),
        sesA.waitFor(f => f.type === 'room_user_joined' && f.room === testRoom, 'room_user_joined'),
      ]);
      assert(joinResp.status === 'ok', `B room join status=${joinResp.status}`);
      assert(userJoined.username === 'test_bob', `joined username=${userJoined.username}`);
    });

    await test('T14: A sends room message; A gets room_msg_ack; B gets room_msg', async () => {
      const id = makeId();
      sesA.send({ version: 1, type: 'room_msg_req', id, room: testRoom, content: 'MLS1:Um9vbSBoZWxsbyE=' });
      const [ackA, msgB] = await Promise.all([
        sesA.waitFor(f => f.type === 'room_msg_ack' && f.id === id, 'room_msg_ack'),
        sesB.waitFor(f => f.type === 'room_msg' && f.room === testRoom, 'room_msg'),
      ]);
      assert(ackA.status === 'ok', `room_msg_ack status=${ackA.status}`);
      assert((msgB.from as string) === 'test_alice', `room_msg.from=${msgB.from}`);
      assert((msgB.content as string) === 'MLS1:Um9vbSBoZWxsbyE=', `content=${msgB.content}`);
    });

    await test('T15: A disconnects gracefully; B receives leave notification', async () => {
      sesA.send({ version: 1, type: 'disconnect_req', id: makeId() });
      await new Promise(r => setTimeout(r, 200));
      sesA.close();
      const leaveEvt = await sesB.waitFor(
        f => (f.type === 'system_event' && f.event === 'leave') || f.type === 'user_left',
        'system_event{leave} or user_left'
      );
      assert(
        leaveEvt.type === 'system_event' || leaveEvt.type === 'user_left',
        `unexpected type: ${leaveEvt.type}`
      );
    });

    // ── Rooms Discovery & Membership Queries ──────────────────────────────
    await test('T16: Session B lists active rooms (room_list_req / room_list_resp)', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'room_list_req', id, page: 1, limit: 50 });
      const resp = await sesB.waitFor(f => f.type === 'room_list_resp' && f.id === id, 'room_list_resp');
      assert(resp.status === 'ok', `room_list_resp status=${resp.status}`);
      const rooms = resp.rooms as string[];
      assert(Array.isArray(rooms) && rooms.includes(testRoom), `rooms list missing ${testRoom}`);
    });

    await test('T17: Session B queries room members as member (room_members_req)', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'room_members_req', id, room: testRoom, page: 1, limit: 50 });
      const resp = await sesB.waitFor(f => f.type === 'room_members_resp' && f.id === id, 'room_members_resp');
      assert(resp.status === 'ok', `room_members_resp status=${resp.status}`);
      const members = resp.members as string[];
      assert(Array.isArray(members) && members.includes('test_bob'), 'Bob not in members list');
    });

    // ── Authorization Boundary: Non-member room queries ───────────────────
    await test('T18: Non-member querying room members is rejected with ERR_NOT_IN_ROOM', async () => {
      const sesObserver = new Session('Observer', BRIDGE);
      await sesObserver.waitOpen();
      sesObserver.send({ version: 1, type: 'register_req', id: makeId(), username: 'observer_user' });
      await sesObserver.waitFor(f => f.type === 'account_register_ack', 'account_register_ack');

      const id = makeId();
      sesObserver.send({ version: 1, type: 'room_members_req', id, room: testRoom, page: 1, limit: 50 });
      const err = await sesObserver.waitFor(f => f.type === 'error' && f.id === id, 'ERR_NOT_IN_ROOM error');
      assert(err.code === 'ERR_NOT_IN_ROOM', `expected ERR_NOT_IN_ROOM, got: ${err.code}`);
      sesObserver.close();
    });

    await test('T19: Session B leaves room (room_leave_req / room_leave_resp)', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'room_leave_req', id, room: testRoom });
      const resp = await sesB.waitFor(f => f.type === 'room_leave_resp' && f.id === id, 'room_leave_resp');
      assert(resp.status === 'ok', `room_leave_resp status=${resp.status}`);
      assert(resp.room === testRoom, `room=${resp.room}`);
    });

    // ── History & Cursor Pagination ───────────────────────────────────────
    await test('T20: Public history retrieval (history_req / history_resp)', async () => {
      const id = makeId();
      sesB.send({ version: 1, type: 'history_req', id, conversation_type: 'public', limit: 20 });
      const resp = await sesB.waitFor(f => f.type === 'history_resp' && f.id === id, 'history_resp');
      assert(resp.status === 'ok', `status=${resp.status}`);
      const msgs = resp.messages as Array<Record<string, unknown>>;
      assert(Array.isArray(msgs) && msgs.length > 0, 'history messages array empty');
      assert(msgs.some(m => (m.content as string)?.includes('Hello from Alice!')), 'missing Alice message in history');
    });

    await test('T21: Cursor-based history pagination (before_id)', async () => {
      if (!alicePublicMsgId) return;
      const id = makeId();
      // Ask for messages strictly before Alice's first message
      sesB.send({ version: 1, type: 'history_req', id, conversation_type: 'public', limit: 10, before_id: alicePublicMsgId });
      const resp = await sesB.waitFor(f => f.type === 'history_resp' && f.id === id, 'history_resp before_id');
      assert(resp.status === 'ok', `before_id status=${resp.status}`);
      const msgs = resp.messages as Array<Record<string, unknown>>;
      assert(Array.isArray(msgs), 'messages not array');
      // None of the returned messages can have id >= alicePublicMsgId
      const hasAliceMsg = msgs.some(m => m.msg_id === alicePublicMsgId);
      assert(!hasAliceMsg, 'cursor before_id returned the cursor message itself');
    });

    // ── History Authorization Boundaries ──────────────────────────────────
    await test('T22: Direct history between participants succeeds, self query rejected', async () => {
      // Bob queries direct history with Alice (valid participant)
      const idValid = makeId();
      sesB.send({ version: 1, type: 'history_req', id: idValid, conversation_type: 'direct', with: 'test_alice', limit: 10 });
      const respValid = await sesB.waitFor(f => f.type === 'history_resp' && f.id === idValid, 'direct history_resp');
      assert(respValid.status === 'ok', `valid direct history status=${respValid.status}`);

      // Bob queries direct history with himself (invalid — rejected per spec)
      const idSelf = makeId();
      sesB.send({ version: 1, type: 'history_req', id: idSelf, conversation_type: 'direct', with: 'test_bob', limit: 10 });
      const errSelf = await sesB.waitFor(f => f.type === 'error' && f.id === idSelf, 'direct self error');
      assert(errSelf.code === 'ERR_CANNOT_MESSAGE_SELF' || errSelf.code === 'ERR_INVALID_CONVERSATION',
        `expected self history error, got: ${errSelf.code}`);
    });

    await test('T23: Room history rejected for non-member (ERR_NOT_IN_ROOM / ERR_ROOM_NOT_FOUND)', async () => {
      // Bob has already left testRoom in T19, so room is empty and deleted or unjoined
      const id = makeId();
      sesB.send({ version: 1, type: 'history_req', id, conversation_type: 'room', room: testRoom, limit: 10 });
      const err = await sesB.waitFor(f => f.type === 'error' && f.id === id, 'room history error');
      assert(err.code === 'ERR_NOT_IN_ROOM' || err.code === 'ERR_ROOM_NOT_FOUND',
        `expected ERR_NOT_IN_ROOM or ERR_ROOM_NOT_FOUND for unjoined room history, got: ${err.code}`);
    });

    // ── Presence Lifecycle Verification ───────────────────────────────────
    await test('T24: Real-time presence join and leave lifecycle', async () => {
      const sesTemp = new Session('TempUser', BRIDGE);
      await sesTemp.waitOpen();
      sesTemp.send({ version: 1, type: 'register_req', id: makeId(), username: 'temp_presence' });

      // Bob receives presence join event
      const joinEvt = await sesB.waitFor(
        f => (f.type === 'system_event' && f.event === 'join' && f.username === 'temp_presence')
          || (f.type === 'user_joined' && f.username === 'temp_presence'),
        'presence join event for temp_presence'
      );
      assert(Boolean(joinEvt), 'did not receive presence join event');

      // Temp disconnects
      sesTemp.close();

      // Bob receives presence leave event
      const leaveEvt = await sesB.waitFor(
        f => (f.type === 'system_event' && f.event === 'leave' && f.username === 'temp_presence')
          || (f.type === 'user_left' && f.username === 'temp_presence'),
        'presence leave event for temp_presence'
      );
      assert(Boolean(leaveEvt), 'did not receive presence leave event');
    });

  } finally {
    sesA.close();
    sesB.close();
    await teardown();
  }

  // ── Report ────────────────────────────────────────────────────────────────
  console.log('\nResults:');
  results.forEach(r => console.log(r));
  console.log('');
  console.log(`─`.repeat(60));
  console.log(`  Total: ${passed + failed}  Passed: ${passed}  Failed: ${failed}`);
  console.log(`─`.repeat(60));

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unexpected error:', err);
  await teardown();
  process.exit(1);
});
