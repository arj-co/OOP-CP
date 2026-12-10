/**
 * useChatSocket.ts — WebSocket hook implementing the exact v1 JSON protocol
 * as defined in docs/PROTOCOL_SPECIFICATION.md and common/include/protocol.h.
 *
 * Implements:
 * 1. People: Online users registry, presence events (join/leave) tracking.
 * 2. Rooms: Discovered room listing, join/leave lifecycle, room members listing, room events.
 * 3. History: Cursor-based pagination (before_id, after_id), authorization enforcement.
 * 4. Flight Recorder: Message metadata tracking (correlation ID, server msg_id, protocol version,
 *    ACK status, persistence state, and exact raw payload).
 * 5. Protocol Lens: Real-time inbound/outbound wire frame capture with redaction support.
 * 6. System Lab: Real connection metrics (uptime, inbound/outbound frame and byte counters).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AttachmentMetadata,
  ActiveCallState,
  CallMode,
  CallSignal,
  ChatMessage,
  ConnectionStatus,
  HistoryEntry,
  ProtocolFrame,
  PresenceEvent,
  RoomLifecycleEvent,
  RoomMeetingCredentials,
} from '../types';
import { MAX_WIRE_FRAME_BYTES } from '../protocol';
import { loadLocalMlsDevice, type LocalMlsDevice } from '../crypto/vault';
import { decodeMlsControl, decodeMlsMessage, encodeMlsControl, encodeMlsMessage } from '../crypto/wire';
import { deriveDeviceSafetyCode } from '../crypto/mls';
import { decryptAttachment, encryptAttachment, type EncryptedAttachmentDescriptor } from '../crypto/attachments';

// ── Counter for correlation IDs ────────────────────────────────────────────
let _reqCounter = 0;
const makeId = () => `fe-${++_reqCounter}-${Date.now()}`;

interface PendingDirectMessage {
  localId: string;
  content: string;
  wireAttachment?: AttachmentMetadata;
  displayAttachment?: AttachmentMetadata;
  attachmentSecret?: EncryptedAttachmentDescriptor;
}

interface DecryptedDirectPayload {
  text: string;
  attachment?: EncryptedAttachmentDescriptor;
}

function directGroupId(a: string, aDevice: string, b: string, bDevice: string): string {
  const pair = [
    { account: a.toLocaleLowerCase('en-US'), deviceId: aDevice },
    { account: b.toLocaleLowerCase('en-US'), deviceId: bDevice },
  ].sort((left, right) => `${left.account}\u0000${left.deviceId}`.localeCompare(`${right.account}\u0000${right.deviceId}`));
  return `dm-v1:${JSON.stringify(pair)}`;
}

function decodePackage(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

function encodePackage(value: Uint8Array): string {
  return btoa(Array.from(value, byte => String.fromCharCode(byte)).join(''));
}

// ── Server message shape (union of all known server→client types) ──────────
interface ServerFrame {
  version?: number;
  type?: string;
  // Correlation
  id?: string;
  // Status
  status?: 'ok' | 'error';
  // Account registration/login acknowledgement
  username?: string;
  user_id?: number;
  auth_token?: string;
  // msg_ack, msg_direct_ack, room_msg_ack
  msg_id?: string;
  to?: string;
  room?: string;
  attachment?: AttachmentMetadata;
  call_id?: string;
  mode?: CallMode;
  peer?: string;
  role?: 'caller' | 'callee';
  signal_id?: string;
  signal_type?: 'offer' | 'answer' | 'ice_candidate';
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  // msg_broadcast, msg_direct, room_msg
  from?: string;
  content?: string;
  timestamp?: number;
  // system_event
  event?: string; // "join" | "leave"
  detail?: string;
  // user_list_resp
  users?: string[];
  count?: number;
  total_users?: number;
  page?: number;
  total_pages?: number;
  // room_list_resp
  rooms?: string[];
  total_rooms?: number;
  // room_members_resp
  members?: string[];
  total_members?: number;
  // history_resp
  messages?: HistoryEntry[];
  has_more?: boolean;
  conversation_type?: string;
  with?: string;
  // error
  code?: string;
}

// ── Hook API ───────────────────────────────────────────────────────────────
export interface ChatSocketAPI {
  status: ConnectionStatus;
  username: string | null;
  call: ActiveCallState | null;
  callSignals: CallSignal[];
  callError: string | null;
  onlineUsers: string[];
  totalUsers: number;
  presenceEvents: PresenceEvent[];

  // Rooms
  joinedRooms: string[];
  discoveredRooms: string[];
  roomMembers: Record<string, string[]>;
  roomEvents: RoomLifecycleEvent[];
  roomError: string | null;
  totalRooms: number;
  roomListPage: number;
  roomListTotalPages: number;

  // Messaging & History
  messages: ChatMessage[];
  historyEntries: HistoryEntry[];
  historyHasMore: boolean;
  historyCount: number;
  historyError: string | null;

  // Pagination for user list
  userListPage: number;
  userListTotalPages: number;

  // Protocol Lens & System Lab Stats
  protocolFrames: ProtocolFrame[];
  connectedAt: Date | null;
  inboundCount: number;
  outboundCount: number;
  inboundBytes: number;
  outboundBytes: number;

  // Connection management
  connect(bridgeUrl: string, loginAs: string, password: string, mode: 'login' | 'register'): void;
  disconnect(): void;

  // One-to-one calling
  startCall(peer: string, mode: CallMode): boolean;
  acceptCall(): void;
  rejectCall(): void;
  cancelCall(): void;
  endCall(errorMessage?: string): void;
  markCallActive(): void;
  sendCallSignal(callId: string, signal: Omit<CallSignal, 'id' | 'callId' | 'from'>): boolean;
  getIceServers(): Promise<RTCIceServer[]>;
  getRoomMeetingCredentials(room: string): Promise<RoomMeetingCredentials>;
  getRoomMeetingMediaKey(room: string): Promise<{ key: Uint8Array; epoch: number }>;
  clearCallError(): void;

  // Messaging
  sendPublic(content: string, attachment?: AttachmentMetadata): void;
  sendPrivate(to: string, content: string, attachment?: AttachmentMetadata): void;

  // Attachments
  uploadAttachment(
    file: File,
    scope: { conversationType: 'public' | 'direct' | 'room'; targetUser?: string; roomName?: string },
    onProgress?: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<AttachmentMetadata>;
  fetchAttachmentUrl(attachmentId: string, download?: boolean): Promise<string>;

  // Rooms
  createRoom(room: string): void;
  joinRoom(room: string): void;
  leaveRoom(room: string): void;
  sendRoomMessage(room: string, content: string, attachment?: AttachmentMetadata): void;
  requestRoomList(page?: number, limit?: number): void;
  requestRoomMembers(room: string, page?: number, limit?: number): void;
  clearRoomError(): void;

  // Queries
  requestUserList(page?: number, limit?: number): void;
  requestHistory(
    conversationType: 'public' | 'direct' | 'room',
    opts?: {
      with?: string;
      room?: string;
      limit?: number;
      before_id?: string;
      after_id?: string;
    }
  ): void;
  clearHistoryError(): void;

  // Diagnostics & Lab
  clearMessages(): void;
  clearProtocolFrames(): void;
  sendRawFrame(raw: string): boolean;
}

export function useChatSocket(): ChatSocketAPI {
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [username, setUsername] = useState<string | null>(null);
  const [call, setCall] = useState<ActiveCallState | null>(null);
  const [callSignals, setCallSignals] = useState<CallSignal[]>([]);
  const [callError, setCallError] = useState<string | null>(null);
  const [onlineUsers, setOnlineUsers] = useState<string[]>([]);
  const [totalUsers, setTotalUsers] = useState<number>(0);
  const [presenceEvents, setPresenceEvents] = useState<PresenceEvent[]>([]);

  // Rooms state
  const [joinedRooms, setJoinedRooms] = useState<string[]>([]);
  const [discoveredRooms, setDiscoveredRooms] = useState<string[]>([]);
  const [roomMembers, setRoomMembers] = useState<Record<string, string[]>>({});
  const [roomEvents, setRoomEvents] = useState<RoomLifecycleEvent[]>([]);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [totalRooms, setTotalRooms] = useState<number>(0);
  const [roomListPage, setRoomListPage] = useState<number>(1);
  const [roomListTotalPages, setRoomListTotalPages] = useState<number>(1);

  // Messaging state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [historyHasMore, setHistoryHasMore] = useState<boolean>(false);
  const [historyCount, setHistoryCount] = useState<number>(0);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // User list pagination
  const [userListPage, setUserListPage] = useState<number>(1);
  const [userListTotalPages, setUserListTotalPages] = useState<number>(1);

  // Protocol Lens & System Lab metrics
  const [protocolFrames, setProtocolFrames] = useState<ProtocolFrame[]>([]);
  const [connectedAt, setConnectedAt] = useState<Date | null>(null);
  const [inboundCount, setInboundCount] = useState<number>(0);
  const [outboundCount, setOutboundCount] = useState<number>(0);
  const [inboundBytes, setInboundBytes] = useState<number>(0);
  const [outboundBytes, setOutboundBytes] = useState<number>(0);

  const wsRef = useRef<WebSocket | null>(null);
  const usernameRef = useRef<string | null>(null);
  const authTokenRef = useRef<string | null>(null);
  const httpBaseUrlRef = useRef<string>('');
  const callRef = useRef<ActiveCallState | null>(null);
  const pendingLoginRef = useRef<{ username: string; password: string; mode: 'login' | 'register' } | null>(null);
  const mlsRef = useRef<LocalMlsDevice | null>(null);
  const mlsInitRef = useRef<Promise<LocalMlsDevice> | null>(null);
  const directHandshakeSent = useRef(new Set<string>());
  const directLocalPackages = useRef(new Map<string, Uint8Array>());
  const directPendingMessages = useRef(new Map<string, PendingDirectMessage[]>());
  const attachmentSecrets = useRef(new Map<string, EncryptedAttachmentDescriptor>());
  const attachmentWireMetadata = useRef(new Map<string, AttachmentMetadata>());
  const directReceiveQueue = useRef<Promise<void>>(Promise.resolve());
  const roomReceiveQueue = useRef<Promise<void>>(Promise.resolve());
  const roomJoinPackages = useRef(new Map<string, Uint8Array>());
  const roomExpectedGroups = useRef(new Map<string, string>());
  const roomNeedsRekey = useRef(new Map<string, string>());
  const pendingRoomAdds = useRef(new Map<string, { groupId: string; joiner: { account: string; deviceId: string }; keyPackage: Uint8Array; expected: Set<string>; verified: Set<string>; committing: boolean }>());
  const completeRoomAddRef = useRef<((key: string, local: LocalMlsDevice, room: string) => Promise<void>) | null>(null);

  // Map from correlation id → local message id (for ACK tracking)
  const pendingAcks = useRef(new Map<string, string>());
  const pendingEncryptedHistory = useRef(new Map<string, HistoryEntry>());
  // Map from correlation id → request type for error routing
  const pendingReqTypes = useRef(new Map<string, string>());

  // Track server msg_ids we have received to prevent duplicates on reconnect
  const seenMsgIds = useRef(new Set<string>());

  const setCurrentCall = useCallback((next: ActiveCallState | null) => {
    callRef.current = next;
    setCall(next);
    if (!next) setCallSignals([]);
  }, []);

  // Keep username ref current
  useEffect(() => { usernameRef.current = username; }, [username]);

  // ── Record a wire frame in the Protocol Lens buffer ───────────────────────
  const recordFrame = useCallback((
    direction: 'in' | 'out',
    rawText: string,
    bytes: number
  ) => {
    const safeRawText = rawText
      .replace(/("password"\s*:\s*")((?:\\.|[^"\\])*)(")/gi, '$1[REDACTED]$3')
      .replace(/("auth_token"\s*:\s*")((?:\\.|[^"\\])*)(")/gi, '$1[REDACTED]$3')
      .replace(/("sdp"\s*:\s*")((?:\\.|[^"\\])*)(")/gi, '$1[CALL DATA REDACTED]$3')
      .replace(/("candidate"\s*:\s*")((?:\\.|[^"\\])*)(")/gi, '$1[CALL DATA REDACTED]$3');
    let parsed: Record<string, unknown> | undefined;
    let protoVersion: 'v1-structured' | 'v0-legacy' | 'unknown' = 'unknown';
    let type: string | undefined;
    let correlationId: string | undefined;
    let summary = safeRawText.slice(0, 80);

    try {
      parsed = JSON.parse(safeRawText) as Record<string, unknown>;
      protoVersion = parsed.version === 1 ? 'v1-structured' : 'unknown';
      type = typeof parsed.type === 'string' ? parsed.type : undefined;
      correlationId = typeof parsed.id === 'string' ? parsed.id : undefined;

      if (type) {
        summary = `${direction === 'in' ? '←' : '→'} ${type}${correlationId ? ` [${correlationId}]` : ''}`;
        if (parsed.from) summary += ` from:${parsed.from}`;
        if (parsed.to) summary += ` to:${parsed.to}`;
        if (parsed.room) summary += ` #${parsed.room}`;
      }
    } catch {
      // Legacy v0 plain text or unparsed
      protoVersion = 'v0-legacy';
      summary = `${direction === 'in' ? '←' : '→'} (v0) ${safeRawText.trim()}`;
    }

    const frame: ProtocolFrame = {
      id: `frame-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date(),
      direction,
      rawText: safeRawText,
      wireBytes: bytes,
      parsed,
      protocolVersion: protoVersion,
      type,
      correlationId,
      summary,
    };

    setProtocolFrames(prev => [frame, ...prev.slice(0, 199)]);
  }, []);

  // ── Message factory ───────────────────────────────────────────────────
  const appendMessage = useCallback(
    (msg: Omit<ChatMessage, 'id' | 'timestamp'> & { id?: string; timestamp?: Date }): string => {
      const id = msg.id ?? `local-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const full: ChatMessage = {
        ...msg,
        id,
        timestamp: msg.timestamp ?? new Date(),
        protocolVersion: msg.protocolVersion ?? 1,
      };
      setMessages(prev => [...prev.slice(-800), full]);
      return id;
    },
    []
  );

  // ── Send a raw JSON frame to the server ───────────────────────────────
  const sendFrame = useCallback((obj: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const json = JSON.stringify(obj);
    const wireBytes = new TextEncoder().encode(json).length + 1; // +1 for '\n'
    if (wireBytes > MAX_WIRE_FRAME_BYTES) {
      appendMessage({
        kind: 'error',
        sender: 'client',
        body: `Message too large (${wireBytes} bytes > ${MAX_WIRE_FRAME_BYTES} limit). Shorten your message.`,
        own: false,
        protocolVersion: 1,
        persistence: 'failed',
      });
      return false;
    }

    ws.send(json);
    setOutboundCount(prev => prev + 1);
    setOutboundBytes(prev => prev + wireBytes);
    const frameType = typeof obj.type === 'string' ? obj.type : '';
    const recordJson = frameType === 'login_req' || frameType === 'account_register_req'
      ? JSON.stringify({ ...obj, password: '[REDACTED]' })
      : json;
    recordFrame('out', recordJson, wireBytes);
    return true;
  }, [appendMessage, recordFrame]);

  const ensureMlsDevice = useCallback((): Promise<LocalMlsDevice> => {
    if (mlsRef.current) return Promise.resolve(mlsRef.current);
    if (!mlsInitRef.current) {
      const account = usernameRef.current;
      if (!account) return Promise.reject(new Error('Sign in before setting up encrypted chat'));
      mlsInitRef.current = loadLocalMlsDevice(account).then(local => {
        mlsRef.current = local;
        return local;
      }).catch(error => {
        mlsInitRef.current = null;
        throw error;
      });
    }
    return mlsInitRef.current;
  }, []);

  const flushPendingDirectMessages = useCallback(async (
    local: LocalMlsDevice,
    account: string,
    recipient: string,
    groupId: string,
  ) => {
    const pending = directPendingMessages.current.get(account) ?? [];
    for (const message of pending) {
      const payload: DecryptedDirectPayload = {
        text: message.content,
        ...(message.attachmentSecret ? { attachment: message.attachmentSecret } : {}),
      };
      const encrypted = await local.device.encrypt(groupId, JSON.stringify(payload));
      const id = makeId();
      pendingAcks.current.set(id, message.localId);
      const sent = sendFrame({
        version: 1, type: 'msg_direct_req', id, to: recipient,
        content: encodeMlsMessage(encrypted),
        ...(message.wireAttachment ? { attachment: message.wireAttachment } : {}),
      });
      if (sent) {
        await local.persist();
        setMessages(prev => prev.map(item => item.id === message.localId
          ? { ...item, correlationId: id, status: 'pending', persistence: 'pending', pending: true }
          : item));
      } else {
        pendingAcks.current.delete(id);
        setMessages(prev => prev.map(item => item.id === message.localId
          ? { ...item, status: 'failed', persistence: 'failed', pending: false }
          : item));
      }
    }
    directPendingMessages.current.delete(account);
  }, [sendFrame]);

  const handleDirectEncryptionFrame = useCallback(async (frame: ServerFrame): Promise<{ handled: boolean; plaintext?: string; attachment?: AttachmentMetadata }> => {
    const from = frame.from;
    const content = frame.content ?? '';
    if (!from) return { handled: false };
    const account = from.toLocaleLowerCase('en-US');
    const control = decodeMlsControl(content);
    const local = await ensureMlsDevice();
    if (control?.type === 'key_package') {
      const packageBytes = decodePackage(control.package);
      const remote = { account, deviceId: control.device_id };
      const inspected = await local.device.inspectKeyPackage(packageBytes);
      if (inspected.account !== remote.account || inspected.deviceId !== remote.deviceId || inspected.fingerprint !== control.fingerprint.toLowerCase()) {
        throw new Error('The received MLS key package identity or fingerprint is inconsistent');
      }
      if (!local.device.isPinnedDevice(remote, inspected.fingerprint)) {
        const safetyCode = await deriveDeviceSafetyCode(local.device.localFingerprint, inspected.fingerprint);
        const approved = window.prompt(
          `Verify ${from}'s device through a separate trusted channel. Both devices should show the same safety code. Compare it by voice or in person; if it differs, cancel.\n\nSafety code: ${safetyCode}\n\nRemote fingerprint: ${inspected.fingerprint}\n\nEnter the safety code only after comparing it:`,
        );
        if (!approved || approved.trim().replace(/\s+/g, '').toLowerCase() !== safetyCode.replace(/\s+/g, '').toLowerCase()) {
          throw new Error(`Device ${from} was not verified. No message was decrypted or sent.`);
        }
        await local.device.pinDeviceKeyPackage(packageBytes, remote, inspected.fingerprint);
        await local.persist();
      } else {
        await local.device.pinDeviceKeyPackage(packageBytes, remote, inspected.fingerprint);
      }

      const peerKey = `${account}\u0000${remote.deviceId}`;
      const packageContext = `dm:${peerKey}`;
      const wildcardContext = `dm:${account}\u0000*`;
      let localPackage = directLocalPackages.current.get(peerKey) ?? local.device.getPendingKeyPackage(packageContext);
      if (!localPackage) {
        localPackage = directLocalPackages.current.get(`${account}\u0000*`) ?? local.device.getPendingKeyPackage(wildcardContext);
        if (localPackage) {
          local.device.bindPendingKeyPackageContext(wildcardContext, packageContext);
          directLocalPackages.current.delete(`${account}\u0000*`);
        }
      }
      if (!localPackage) localPackage = await local.device.createKeyPackage(packageContext);
      directLocalPackages.current.set(peerKey, localPackage);
      await local.persist();
      if (!directHandshakeSent.current.has(account)) {
        directHandshakeSent.current.add(account);
        const sent = sendFrame({ version: 1, type: 'msg_direct_req', id: makeId(), to: from,
          content: encodeMlsControl({ version: 1, type: 'key_package',
            device_id: local.device.identity.deviceId,
            fingerprint: local.device.localFingerprint,
            package: encodePackage(localPackage) }) });
        if (!sent) directHandshakeSent.current.delete(account);
      }

      const localKey = `${local.device.identity.account}\u0000${local.device.identity.deviceId}`;
      const groupId = directGroupId(local.device.identity.account, local.device.identity.deviceId, account, remote.deviceId);
      if (localKey.localeCompare(peerKey) < 0 && !local.device.hasGroup(groupId)) {
        await local.device.createGroup(groupId, localPackage);
        const result = await local.device.addMember(groupId, packageBytes);
        await local.persist();
        sendFrame({ version: 1, type: 'msg_direct_req', id: makeId(), to: from,
          content: encodeMlsControl({ version: 1, type: 'welcome', group_id: groupId,
            inviter_device_id: local.device.identity.deviceId,
            inviter_package: encodePackage(localPackage),
            welcome: encodePackage(result.welcome) }) });
        await flushPendingDirectMessages(local, account, from, groupId);
        directLocalPackages.current.delete(peerKey);
      }
      return { handled: true };
    }
    if (control?.type === 'welcome') {
      const inviterPackage = decodePackage(control.inviter_package);
      const inviter = await local.device.inspectKeyPackage(inviterPackage);
      if (inviter.account !== account || inviter.deviceId !== control.inviter_device_id ||
          !local.device.isPinnedDevice(inviter, inviter.fingerprint)) {
        throw new Error('The MLS Welcome inviter has not been independently verified');
      }
      if (!local.device.hasGroup(control.group_id)) {
        const peerKey = `${account}\u0000${inviter.deviceId}`;
        const ownPackage = directLocalPackages.current.get(peerKey) ?? local.device.getPendingKeyPackage(`dm:${peerKey}`);
        if (!ownPackage) throw new Error('The one-use local MLS key package for this conversation is missing');
        await local.device.acceptWelcome(control.group_id, decodePackage(control.welcome), ownPackage);
        await local.persist();
      }
      await flushPendingDirectMessages(local, account, from, control.group_id);
      directLocalPackages.current.delete(`${account}\u0000${control.inviter_device_id}`);
      return { handled: true };
    }
    if (control) return { handled: true };

    const encrypted = decodeMlsMessage(content);
    if (!encrypted) return { handled: false };
    const groupId = local.device.groupIds().find(id => {
      if (!id.startsWith('dm-v1:')) return false;
      try {
        const members = JSON.parse(id.slice('dm-v1:'.length)) as Array<{ account: string }>;
        return members.some(member => member.account === account);
      } catch { return false; }
    });
    if (!groupId) throw new Error(`No verified MLS conversation exists for ${from}`);
    const result = await local.device.process(groupId, encrypted);
    await local.persist();
    if (result.kind === 'state-update') return { handled: true };
    let parsed: unknown;
    try { parsed = JSON.parse(result.plaintext); } catch { throw new Error('Encrypted message has an unsupported payload'); }
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { text?: unknown }).text !== 'string') {
      throw new Error('Encrypted message payload is invalid');
    }
    const payload = parsed as DecryptedDirectPayload;
    let displayAttachment: AttachmentMetadata | undefined;
    if (payload.attachment !== undefined) {
      const descriptor = payload.attachment;
      if (descriptor.version !== 1 || typeof descriptor.key !== 'string' || typeof descriptor.iv !== 'string' ||
          typeof descriptor.filename !== 'string' || typeof descriptor.mime_type !== 'string' ||
          typeof descriptor.category !== 'string' || typeof descriptor.size_bytes !== 'number' ||
          !frame.attachment?.attachment_id) {
        throw new Error('Encrypted attachment descriptor is invalid or has no stored ciphertext');
      }
      await local.storeAttachmentSecret(frame.attachment.attachment_id, descriptor);
      attachmentSecrets.current.set(frame.attachment.attachment_id, descriptor);
      attachmentWireMetadata.current.set(frame.attachment.attachment_id, frame.attachment);
      displayAttachment = {
        ...frame.attachment,
        filename: descriptor.filename,
        mime_type: descriptor.mime_type,
        category: descriptor.category,
        size_bytes: descriptor.size_bytes,
      };
    } else if (frame.attachment?.attachment_id) {
      throw new Error('Stored attachment has no MLS-protected decryption metadata');
    }
    return { handled: true, plaintext: payload.text, attachment: displayAttachment };
  }, [ensureMlsDevice, flushPendingDirectMessages, sendFrame]);

  const handleRoomEncryptionFrame = useCallback(async (frame: ServerFrame): Promise<void> => {
    const room = frame.room;
    const sender = frame.from;
    const content = frame.content ?? '';
    if (!room || !sender) throw new Error('Room encryption frame is missing its room or sender');
    const local = await ensureMlsDevice();
    const control = decodeMlsControl(content);
    if (control?.type === 'room_key_package_request') {
      if (control.room.toLocaleLowerCase('en-US') !== room.toLocaleLowerCase('en-US')) throw new Error('Room key request room does not match its transport room');
      const joinerPackage = decodePackage(control.package);
      const joiner = { account: sender.toLocaleLowerCase('en-US'), deviceId: control.device_id };
      const inspected = await local.device.inspectKeyPackage(joinerPackage);
      if (inspected.account !== joiner.account || inspected.deviceId !== joiner.deviceId || inspected.fingerprint !== control.fingerprint.toLowerCase()) {
        throw new Error('Room join MLS key package identity or fingerprint is inconsistent');
      }
      if (!local.device.isPinnedDevice(joiner, inspected.fingerprint)) {
        const safetyCode = await deriveDeviceSafetyCode(local.device.localFingerprint, inspected.fingerprint);
        const approved = window.prompt(`Verify ${sender}'s device through a separate trusted channel before it joins #${room}. Compare this safety code with them out of band; cancel if it differs.\n\nSafety code: ${safetyCode}\n\nEnter the code after comparing it:`);
        if (!approved || approved.trim().replace(/\s+/g, '').toLowerCase() !== safetyCode.replace(/\s+/g, '').toLowerCase()) {
          throw new Error(`Device ${sender} was not verified for room #${room}`);
        }
        await local.device.pinDeviceKeyPackage(joinerPackage, joiner, inspected.fingerprint);
      } else {
        await local.device.pinDeviceKeyPackage(joinerPackage, joiner, inspected.fingerprint);
      }
      const groupId = local.device.getActiveRoomGroup(room);
      if (!groupId || !local.device.hasGroup(groupId)) throw new Error(`Room #${room} has no active MLS group on this device`);
      const members = local.device.groupMemberIdentities(groupId);
      const self = local.device.identity;
      const leader = [...members, joiner].sort((a, b) => `${a.account}\u0000${a.deviceId}`.localeCompare(`${b.account}\u0000${b.deviceId}`))[0];
      const encodedLocalPackage = encodePackage(local.device.exportKeyPackage());
      const message = { version: 1 as const, type: 'room_key_package' as const, room, group_id: groupId,
        device_id: self.deviceId, fingerprint: local.device.localFingerprint, package: encodedLocalPackage };
      sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room, content: encodeMlsControl(message) });
      if (`${leader.account}\u0000${leader.deviceId}` === `${self.account}\u0000${self.deviceId}`) {
        const key = `${room.toLocaleLowerCase('en-US')}\u0000${groupId}\u0000${joiner.account}\u0000${joiner.deviceId}`;
        const expected = new Set(members.map(member => `${member.account}\u0000${member.deviceId}`));
        const pending = { groupId, joiner, keyPackage: joinerPackage, expected, verified: new Set<string>([`${self.account}\u0000${self.deviceId}`]), committing: false };
        pendingRoomAdds.current.set(key, pending);
        // A self acknowledgement is implicit. A single-member room can commit immediately.
        await completeRoomAddRef.current?.(key, local, room);
      }
      // The encrypted MLS acknowledgement proves a current member processed and pinned the join request.
      const ack = await local.device.encrypt(groupId, JSON.stringify({ e2ee_control: 'room_join_verified', room, group_id: groupId, device_id: self.deviceId }));
      sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room, content: encodeMlsMessage(ack) });
      await local.persist();
      return;
    }
    if (control?.type === 'room_key_package') {
      if (control.room.toLocaleLowerCase('en-US') !== room.toLocaleLowerCase('en-US')) throw new Error('Room key package room does not match its transport room');
      const remotePackage = decodePackage(control.package);
      const expected = { account: sender.toLocaleLowerCase('en-US'), deviceId: control.device_id };
      const inspected = await local.device.inspectKeyPackage(remotePackage);
      if (inspected.account !== expected.account || inspected.deviceId !== expected.deviceId || inspected.fingerprint !== control.fingerprint.toLowerCase()) {
        throw new Error('Room participant MLS identity or fingerprint is inconsistent');
      }
      if (!local.device.isPinnedDevice(expected, inspected.fingerprint)) {
        const safetyCode = await deriveDeviceSafetyCode(local.device.localFingerprint, inspected.fingerprint);
        const approved = window.prompt(`Verify ${sender}'s device for room #${room} using another trusted channel.\n\nSafety code: ${safetyCode}\n\nEnter it after comparing it out of band:`);
        if (!approved || approved.trim().replace(/\s+/g, '').toLowerCase() !== safetyCode.replace(/\s+/g, '').toLowerCase()) throw new Error(`Device ${sender} was not verified for room #${room}`);
        await local.device.pinDeviceKeyPackage(remotePackage, expected, inspected.fingerprint);
      } else {
        await local.device.pinDeviceKeyPackage(remotePackage, expected, inspected.fingerprint);
      }
      const roomKey = room.toLocaleLowerCase('en-US');
      const knownGroup = roomExpectedGroups.current.get(roomKey);
      if (knownGroup && knownGroup !== control.group_id) throw new Error(`Room #${room} participant devices disagree about the MLS group`);
      roomExpectedGroups.current.set(roomKey, control.group_id);
      if (!local.device.hasGroup(control.group_id)) {
        const ownPackage = roomJoinPackages.current.get(room.toLocaleLowerCase('en-US'));
        if (!ownPackage) throw new Error(`The one-use local key package for room #${room} is unavailable`);
      }
      if (local.device.hasGroup(control.group_id)) {
        const expectedGroup = roomExpectedGroups.current.get(roomKey);
        const trustedRoster = expectedGroup === control.group_id && local.device.groupMemberIdentities(control.group_id).every(member =>
          (member.account === local.device.identity.account && member.deviceId === local.device.identity.deviceId) || local.device.isKnownDevice(member),
        );
        if (trustedRoster) {
          local.device.setActiveRoomGroup(room, control.group_id);
          roomJoinPackages.current.delete(roomKey);
          roomExpectedGroups.current.delete(roomKey);
          appendMessage({ kind: 'system', sender: 'encryption', body: `All current participants in room #${room} have verified MLS device identities`, room, own: false });
        }
      }
      await local.persist();
      return;
    }
    if (control?.type === 'room_welcome') {
      if (control.room.toLocaleLowerCase('en-US') !== room.toLocaleLowerCase('en-US') ||
          control.target_account.toLocaleLowerCase('en-US') !== local.device.identity.account ||
          control.target_device_id !== local.device.identity.deviceId) return;
      const inviterPackage = decodePackage(control.inviter_package);
      const inviter = await local.device.inspectKeyPackage(inviterPackage);
      if (inviter.account !== sender.toLocaleLowerCase('en-US') || inviter.deviceId !== control.inviter_device_id ||
          !local.device.isPinnedDevice(inviter, inviter.fingerprint)) throw new Error('Room MLS Welcome inviter has not been independently verified');
      const ownPackage = roomJoinPackages.current.get(room.toLocaleLowerCase('en-US'));
      if (!ownPackage) throw new Error(`The one-use local key package for room #${room} is unavailable`);
      roomExpectedGroups.current.set(room.toLocaleLowerCase('en-US'), control.group_id);
      await local.device.acceptWelcome(control.group_id, decodePackage(control.welcome), ownPackage);
      const trustedRoster = local.device.groupMemberIdentities(control.group_id).every(member =>
        member.account === local.device.identity.account && member.deviceId === local.device.identity.deviceId || local.device.isKnownDevice(member),
      );
      if (trustedRoster) {
        local.device.setActiveRoomGroup(room, control.group_id);
        roomJoinPackages.current.delete(room.toLocaleLowerCase('en-US'));
        roomExpectedGroups.current.delete(room.toLocaleLowerCase('en-US'));
        appendMessage({ kind: 'system', sender: 'encryption', body: `End-to-end encryption established for room #${room}`, room, own: false });
      } else {
        appendMessage({ kind: 'system', sender: 'encryption', body: `Waiting for every current participant in room #${room} to verify their device identity`, room, own: false });
      }
      await local.persist();
      return;
    }
    if (control?.type === 'room_commit') {
      if (control.room.toLocaleLowerCase('en-US') !== room.toLocaleLowerCase('en-US')) throw new Error('Room MLS commit room does not match its transport room');
      if (local.device.hasGroup(control.group_id)) {
        await local.device.process(control.group_id, decodePackage(control.commit));
        const roomKey = room.toLocaleLowerCase('en-US');
        if (roomNeedsRekey.current.get(roomKey) === control.group_id) {
          local.device.setActiveRoomGroup(room, control.group_id);
          roomNeedsRekey.current.delete(roomKey);
        }
        await local.persist();
      }
      return;
    }
    if (control) return;
    const encrypted = decodeMlsMessage(content);
    if (!encrypted) throw new Error('Unencrypted room message rejected by E2EE policy');
    const groupId = local.device.getActiveRoomGroup(room);
    if (!groupId && roomJoinPackages.current.has(room.toLocaleLowerCase('en-US'))) return;
    if (!groupId || !local.device.hasGroup(groupId)) throw new Error(`No verified MLS group exists for room #${room}`);
    const result = await local.device.process(groupId, encrypted);
    await local.persist();
    if (result.kind !== 'application') return;
    let value: unknown;
    try { value = JSON.parse(result.plaintext); } catch { throw new Error('Encrypted room message payload is invalid'); }
    if (value && typeof value === 'object' && (value as { e2ee_control?: unknown }).e2ee_control === 'room_join_verified') {
      const ack = value as { room?: unknown; group_id?: unknown; device_id?: unknown };
      if (ack.room !== room || ack.group_id !== groupId || typeof ack.device_id !== 'string') throw new Error('Invalid encrypted room join acknowledgement');
      const ackKey = `${room.toLocaleLowerCase('en-US')}\u0000${groupId}`;
      for (const [key, pending] of pendingRoomAdds.current) {
        if (!key.startsWith(`${ackKey}\u0000`) || !pending.expected.has(`${sender.toLocaleLowerCase('en-US')}\u0000${ack.device_id}`)) continue;
        pending.verified.add(`${sender.toLocaleLowerCase('en-US')}\u0000${ack.device_id}`);
        await completeRoomAddRef.current?.(key, local, room);
      }
      return;
    }
    if (!value || typeof value !== 'object' || typeof (value as { text?: unknown }).text !== 'string') throw new Error('Encrypted room message payload is invalid');
    const payload = value as DecryptedDirectPayload;
    let displayAttachment: AttachmentMetadata | undefined;
    if (payload.attachment !== undefined) {
      const descriptor = payload.attachment;
      if (descriptor.version !== 1 || typeof descriptor.key !== 'string' || typeof descriptor.iv !== 'string' ||
          typeof descriptor.filename !== 'string' || typeof descriptor.mime_type !== 'string' || typeof descriptor.category !== 'string' ||
          typeof descriptor.size_bytes !== 'number' || !frame.attachment?.attachment_id) throw new Error('Encrypted room attachment descriptor is invalid');
      await local.storeAttachmentSecret(frame.attachment.attachment_id, descriptor);
      attachmentSecrets.current.set(frame.attachment.attachment_id, descriptor);
      attachmentWireMetadata.current.set(frame.attachment.attachment_id, frame.attachment);
      displayAttachment = { ...frame.attachment, filename: descriptor.filename, mime_type: descriptor.mime_type, category: descriptor.category, size_bytes: descriptor.size_bytes };
    } else if (frame.attachment?.attachment_id) throw new Error('Stored room attachment has no MLS-protected decryption metadata');
    appendMessage({ kind: 'room', sender, body: payload.text, room, own: false, msgId: frame.msg_id, attachment: displayAttachment, persistence: 'confirmed', status: 'dispatched' });
    if (frame.msg_id) {
      void local.cacheHistoryEntry({
        id: frame.msg_id, msg_id: frame.msg_id, type: 'room', from: sender, room,
        content: payload.text, timestamp: frame.timestamp ?? Math.floor(Date.now() / 1000),
        ...(displayAttachment ? { attachment: displayAttachment } : {}),
      }).catch(() => undefined);
    }
  }, [appendMessage, ensureMlsDevice, sendFrame]);

  const completeRoomAddIfReady = useCallback(async (key: string, local: LocalMlsDevice, room: string) => {
    const pending = pendingRoomAdds.current.get(key);
    if (!pending || pending.committing || [...pending.expected].some(member => !pending.verified.has(member))) return;
    pending.committing = true;
    try {
      const result = await local.device.addMember(pending.groupId, pending.keyPackage);
      const ownPackage = encodePackage(local.device.exportKeyPackage());
      const commitControl = { version: 1 as const, type: 'room_commit' as const, room, group_id: pending.groupId, commit: encodePackage(result.commit) };
      if (!sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room, content: encodeMlsControl(commitControl) })) {
        local.device.clearActiveRoomGroup(room);
        throw new Error('Could not distribute the room MLS membership commit');
      }
      const welcomeControl = { version: 1 as const, type: 'room_welcome' as const, room, group_id: pending.groupId,
        target_account: pending.joiner.account, target_device_id: pending.joiner.deviceId,
        inviter_device_id: local.device.identity.deviceId, inviter_package: ownPackage, welcome: encodePackage(result.welcome) };
      if (!sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room, content: encodeMlsControl(welcomeControl) })) {
        throw new Error('Could not deliver the room MLS Welcome to the joining device');
      }
      await local.persist();
      pendingRoomAdds.current.delete(key);
    } catch (error) {
      pending.committing = false;
      throw error;
    }
  }, [sendFrame]);
  completeRoomAddRef.current = completeRoomAddIfReady;

  // ── Handle incoming server frame ──────────────────────────────────────
  const handleFrame = useCallback((raw: string) => {
    const safeRaw = raw.replace(
      /("auth_token"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
      '$1[REDACTED]$3'
    );
    const bytes = new TextEncoder().encode(raw).length;
    setInboundCount(prev => prev + 1);
    setInboundBytes(prev => prev + bytes);
    recordFrame('in', safeRaw, bytes);

    let frame: ServerFrame;
    try {
      frame = JSON.parse(raw) as ServerFrame;
    } catch {
      appendMessage({
        kind: 'error',
        sender: 'bridge',
        body: `Malformed frame (not JSON): ${raw.slice(0, 60)}`,
        own: false,
        rawPayload: raw,
        persistence: 'not_applicable',
      });
      return;
    }

    const { type, id: corrId } = frame;

    switch (type) {
      // ── Registration ──────────────────────────────────────────────────
      case 'account_register_ack':
      case 'login_ack': {
        if (frame.status === 'ok' && frame.username) {
          const uname = frame.username;
          authTokenRef.current = typeof frame.auth_token === 'string' ? frame.auth_token : null;
          setUsername(uname);
          usernameRef.current = uname;
          void ensureMlsDevice().catch(error => appendMessage({
            kind: 'error', sender: 'encryption',
            body: `Encrypted chat keys are unavailable: ${error instanceof Error ? error.message : 'local key storage failed'}`,
            own: false, persistence: 'failed',
          }));
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `Signed in as ${uname}`,
            rawPayload: safeRaw,
            rawType: type,
            correlationId: corrId,
            persistence: 'not_applicable',
          });
          // Fetch initial online users and rooms
          sendFrame({ version: 1, type: 'user_list_req', id: makeId(), page: 1, limit: 50 });
          sendFrame({ version: 1, type: 'room_list_req', id: makeId(), page: 1, limit: 50 });
        }
        break;
      }

      case 'call_outgoing': {
        if (frame.call_id && frame.peer && frame.mode) {
          setCurrentCall({ id: frame.call_id, peer: frame.peer, mode: frame.mode, direction: 'outgoing', status: 'ringing' });
        }
        break;
      }

      case 'call_incoming': {
        if (frame.call_id && frame.from && frame.mode) {
          if (callRef.current) {
            sendFrame({ version: 1, type: 'call_reject', call_id: frame.call_id });
          } else {
            setCallError(null);
            setCallSignals([]);
            setCurrentCall({ id: frame.call_id, peer: frame.from, mode: frame.mode, direction: 'incoming', status: 'ringing' });
          }
        }
        break;
      }

      case 'call_accepted': {
        if (frame.call_id && frame.peer && frame.mode) {
          setCurrentCall({
            id: frame.call_id,
            peer: frame.peer,
            mode: frame.mode,
            direction: frame.role === 'callee' ? 'incoming' : 'outgoing',
            status: 'connecting',
          });
        }
        break;
      }

      case 'call_signal': {
        const current = callRef.current;
        if (current && frame.call_id === current.id && frame.signal_id && frame.from && frame.signal_type) {
          setCallSignals((prev) => [...prev, {
            id: frame.signal_id!,
            callId: frame.call_id!,
            from: frame.from!,
            signalType: frame.signal_type!,
            description: frame.description,
            candidate: frame.candidate,
          }]);
        }
        break;
      }

      case 'call_failed': {
        setCurrentCall(null);
        setCallError(frame.detail ?? 'Call could not be started.');
        break;
      }

      case 'call_rejected':
      case 'call_cancelled':
      case 'call_ended':
      case 'call_timeout': {
        if (callRef.current && (!frame.call_id || frame.call_id === callRef.current.id)) {
          setCurrentCall(null);
          setCallError(frame.detail ?? (type === 'call_timeout' ? 'No answer.' : 'Call ended.'));
        }
        break;
      }

      // ── Public broadcast (received by others, NOT the sender) ─────────
      case 'msg_broadcast': {
        const msgId = frame.msg_id;
        if (msgId && seenMsgIds.current.has(msgId)) break; // dedup
        if (msgId) seenMsgIds.current.add(msgId);
        appendMessage({
          kind: 'public',
          sender: frame.from ?? '?',
          body: frame.content ?? '',
          msgId,
          attachment: frame.attachment,
          own: false,
          rawType: 'msg_broadcast',
          rawPayload: raw,
          persistence: 'confirmed', // Already committed to SQLite before server broadcast
          status: 'accepted',
        });
        break;
      }

      // ── Server accepted your public message ───────────────────────────
      // Commit-before-ACK semantics: SQLite commit succeeded!
      case 'msg_ack': {
              const localId = corrId ? pendingAcks.current.get(corrId) : undefined;
        if (localId) {
          pendingAcks.current.delete(corrId!);
          const serverMsgId = frame.msg_id;
          if (serverMsgId) seenMsgIds.current.add(serverMsgId);
          setMessages(prev =>
            prev.map(m =>
              m.id === localId
                ? {
                    ...m,
                    msgId: serverMsgId,
                    attachment: m.attachment ?? frame.attachment,
                    status: 'accepted',
                    persistence: 'confirmed',
                    pending: false,
                    rawPayload: raw,
                  }
                : m
            )
          );
        }
        break;
      }

      // ── Incoming private message (you are recipient) ──────────────────
      case 'msg_direct': {
        const msgId = frame.msg_id;
        if (msgId && seenMsgIds.current.has(msgId)) break;
        if (msgId) seenMsgIds.current.add(msgId);
        directReceiveQueue.current = directReceiveQueue.current.then(async () => handleDirectEncryptionFrame(frame)).then(result => {
          if (!result.handled) throw new Error('Unencrypted direct message rejected by E2EE policy');
          if (result.plaintext !== undefined) {
            if (msgId) {
              void ensureMlsDevice().then(local => local.cacheHistoryEntry({
                id: msgId, msg_id: msgId, type: 'direct', from: frame.from ?? '?',
                ...(frame.to ? { to: frame.to } : {}), content: result.plaintext!,
                timestamp: frame.timestamp ?? Math.floor(Date.now() / 1000),
                ...(result.attachment ? { attachment: result.attachment } : {}),
              })).catch(() => undefined);
            }
            appendMessage({
              kind: 'private', sender: frame.from ?? '?', body: result.plaintext, msgId,
              attachment: result.attachment,
              own: false, rawType: 'msg_direct', rawPayload: raw,
              persistence: 'confirmed', status: 'dispatched',
            });
          }
        }).catch(error => {
          const account = (frame.from ?? '').toLocaleLowerCase('en-US');
          const pending = directPendingMessages.current.get(account) ?? [];
          directPendingMessages.current.delete(account);
          const failedIds = new Set(pending.map(message => message.localId));
          if (failedIds.size) setMessages(prev => prev.map(message => failedIds.has(message.id)
            ? { ...message, status: 'failed', persistence: 'failed', pending: false,
                body: `${message.body}\n\nNot sent: identity verification or encrypted key setup failed` }
            : message));
          appendMessage({
            kind: 'error', sender: 'encryption',
            body: `Direct message was not displayed: ${error instanceof Error ? error.message : 'decryption failed'}`,
            own: false, persistence: 'failed', rawType: 'msg_direct', rawPayload: raw,
          });
        }).then(() => undefined);
        break;
      }

      // ── Server accepted + dispatched your private message ─────────────
      // msg_direct_ack confirms stored in SQLite and dispatched to recipient socket
      case 'msg_direct_ack': {
        const localId = corrId ? pendingAcks.current.get(corrId) : undefined;
        if (localId) {
          pendingAcks.current.delete(corrId!);
          const serverMsgId = frame.msg_id;
          if (serverMsgId) seenMsgIds.current.add(serverMsgId);
          const cachedHistory = pendingEncryptedHistory.current.get(localId);
          pendingEncryptedHistory.current.delete(localId);
          if (serverMsgId && cachedHistory) {
            void ensureMlsDevice().then(local => local.cacheHistoryEntry({ ...cachedHistory, id: serverMsgId, msg_id: serverMsgId }))
              .catch(() => undefined);
          }
          setMessages(prev =>
            prev.map(m =>
              m.id === localId
                ? {
                    ...m,
                    msgId: serverMsgId,
                    attachment: m.attachment ?? frame.attachment,
                    status: 'dispatched',
                    persistence: 'confirmed',
                    pending: false,
                    rawPayload: raw,
                  }
                : m
            )
          );
        }
        break;
      }

      // ── Room message (received by other members) ──────────────────────
      case 'room_msg': {
        const msgId = frame.msg_id;
        if (msgId && seenMsgIds.current.has(msgId)) break;
        if (msgId) seenMsgIds.current.add(msgId);
        roomReceiveQueue.current = roomReceiveQueue.current.then(() => handleRoomEncryptionFrame(frame)).catch(error => {
          appendMessage({ kind: 'error', sender: 'encryption',
            body: `Room message was blocked: ${error instanceof Error ? error.message : 'MLS processing failed'}`,
            room: frame.room, own: false, msgId, rawType: 'room_msg', rawPayload: raw, persistence: 'failed' });
        });
        break;
      }

      // ── Server accepted your room message ─────────────────────────────
      case 'room_msg_ack': {
        const localId = corrId ? pendingAcks.current.get(corrId) : undefined;
        if (localId) {
          pendingAcks.current.delete(corrId!);
          const serverMsgId = frame.msg_id;
          if (serverMsgId) seenMsgIds.current.add(serverMsgId);
          const cachedHistory = pendingEncryptedHistory.current.get(localId);
          pendingEncryptedHistory.current.delete(localId);
          if (serverMsgId && cachedHistory) {
            void ensureMlsDevice().then(local => local.cacheHistoryEntry({ ...cachedHistory, id: serverMsgId, msg_id: serverMsgId }))
              .catch(() => undefined);
          }
          setMessages(prev =>
            prev.map(m =>
              m.id === localId
                ? {
                    ...m,
                    msgId: serverMsgId,
                    attachment: m.attachment ?? frame.attachment,
                    status: 'accepted',
                    persistence: 'confirmed',
                    pending: false,
                    rawPayload: raw,
                  }
                : m
            )
          );
        }
        break;
      }

      // ── System presence events ────────────────────────────────────────
      case 'system_event': {
        const ev = frame.event;
        const uname = frame.username ?? '';
        const detail = frame.detail ?? (ev === 'join' ? `${uname} joined the chat` : `${uname} left the chat`);

        if (ev === 'join' || ev === 'leave') {
          const presEvt: PresenceEvent = {
            id: `pres-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: ev,
            username: uname,
            detail,
          };
          setPresenceEvents(prev => [presEvt, ...prev.slice(0, 49)]);

          if (ev === 'join' && uname) {
            setOnlineUsers(prev => (prev.includes(uname) ? prev : [...prev, uname]));
            setTotalUsers(prev => prev + 1);
          } else if (ev === 'leave' && uname) {
            setOnlineUsers(prev => prev.filter(u => u !== uname));
            setTotalUsers(prev => Math.max(0, prev - 1));
          }
        }

        appendMessage({
          kind: 'system',
          sender: 'system',
          body: detail,
          rawType: 'system_event',
          rawPayload: raw,
          persistence: 'not_applicable',
        });
        break;
      }

      // ── Discrete join/left events (protocol compatibility) ────────────
      case 'user_joined': {
        const uname = frame.username ?? '';
        if (uname) {
          const presEvt: PresenceEvent = {
            id: `pres-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: 'join',
            username: uname,
            detail: `${uname} joined the chat`,
          };
          setPresenceEvents(prev => [presEvt, ...prev.slice(0, 49)]);
          setOnlineUsers(prev => (prev.includes(uname) ? prev : [...prev, uname]));
          setTotalUsers(prev => prev + 1);
        }
        appendMessage({
          kind: 'system',
          sender: 'system',
          body: `${uname} joined the chat`,
          rawType: 'user_joined',
          rawPayload: raw,
          persistence: 'not_applicable',
        });
        break;
      }

      case 'user_left': {
        const uname = frame.username ?? '';
        if (uname) {
          const presEvt: PresenceEvent = {
            id: `pres-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: 'leave',
            username: uname,
            detail: `${uname} left the chat`,
          };
          setPresenceEvents(prev => [presEvt, ...prev.slice(0, 49)]);
          setOnlineUsers(prev => prev.filter(u => u !== uname));
          setTotalUsers(prev => Math.max(0, prev - 1));
        }
        appendMessage({
          kind: 'system',
          sender: 'system',
          body: `${uname} left the chat`,
          rawType: 'user_left',
          rawPayload: raw,
          persistence: 'not_applicable',
        });
        break;
      }

      // ── User list response ────────────────────────────────────────────
      case 'user_list_resp': {
        if (frame.status === 'ok') {
          if (frame.users) setOnlineUsers(frame.users);
          setTotalUsers(frame.total_users ?? frame.count ?? frame.users?.length ?? 0);
          setUserListPage(frame.page ?? 1);
          setUserListTotalPages(frame.total_pages ?? 1);
        }
        break;
      }

      // ── Room responses ────────────────────────────────────────────────
      case 'room_create_resp': {
        if (frame.status === 'ok' && frame.room) {
          const r = frame.room;
          void ensureMlsDevice().then(async local => {
            const stalePrefix = `room-v1:${r.toLocaleLowerCase('en-US')}:`;
            for (const staleGroup of local.device.groupIds()) {
              if (staleGroup.startsWith(stalePrefix)) local.device.deleteGroup(staleGroup);
            }
            const groupId = `room-v1:${r.toLocaleLowerCase('en-US')}:${crypto.randomUUID()}`;
            await local.device.createGroup(groupId);
            local.device.setActiveRoomGroup(r, groupId);
            await local.persist();
          }).catch(error => appendMessage({ kind: 'error', sender: 'encryption', room: r, own: false, persistence: 'failed',
            body: `Could not initialize encrypted room #${r}: ${error instanceof Error ? error.message : 'MLS setup failed'}` }));
          setRoomError(null);
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `Room #${r} created and joined`,
            rawType: 'room_create_resp',
            rawPayload: raw,
            persistence: 'not_applicable',
          });
          setJoinedRooms(prev => (prev.includes(r) ? prev : [...prev, r]));
          setDiscoveredRooms(prev => (prev.includes(r) ? prev : [...prev, r]));
          const roomEvt: RoomLifecycleEvent = {
            id: `rm-evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: 'created',
            room: r,
            username: usernameRef.current ?? 'me',
          };
          setRoomEvents(prev => [roomEvt, ...prev.slice(0, 49)]);
        }
        break;
      }

      case 'room_join_resp': {
        if (frame.status === 'ok' && frame.room) {
          const r = frame.room;
          void ensureMlsDevice().then(async local => {
            // A successful server rejoin means this device was absent from the live room
            // while its MLS epoch may have advanced. Discard its stale local epoch; it must
            // receive a fresh Welcome from the current group before sending anything.
            const roomKey = r.toLocaleLowerCase('en-US');
            const stalePrefix = `room-v1:${roomKey}:`;
            for (const staleGroup of local.device.groupIds()) {
              if (staleGroup.startsWith(stalePrefix)) local.device.deleteGroup(staleGroup);
            }
            roomJoinPackages.current.delete(roomKey);
            roomExpectedGroups.current.delete(roomKey);
            const packageContext = `room:${r.toLocaleLowerCase('en-US')}:${crypto.randomUUID()}`;
            const joinPackage = await local.device.createKeyPackage(packageContext);
            roomJoinPackages.current.set(r.toLocaleLowerCase('en-US'), joinPackage);
            await local.persist();
            const request = { version: 1 as const, type: 'room_key_package_request' as const, room: r,
              device_id: local.device.identity.deviceId, fingerprint: local.device.localFingerprint,
              package: encodePackage(joinPackage) };
            if (!sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room: r, content: encodeMlsControl(request) })) {
              roomJoinPackages.current.delete(r.toLocaleLowerCase('en-US'));
              throw new Error('Could not send the room MLS join request');
            }
          }).catch(error => appendMessage({ kind: 'error', sender: 'encryption', room: r, own: false, persistence: 'failed',
            body: `Could not start encrypted join for room #${r}: ${error instanceof Error ? error.message : 'MLS setup failed'}` }));
          setRoomError(null);
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `Joined room #${r}`,
            rawType: 'room_join_resp',
            rawPayload: raw,
            persistence: 'not_applicable',
          });
          setJoinedRooms(prev => (prev.includes(r) ? prev : [...prev, r]));
          // Request member list for newly joined room
          const memId = makeId();
          pendingReqTypes.current.set(memId, 'room_members_req');
          sendFrame({ version: 1, type: 'room_members_req', id: memId, room: r, page: 1, limit: 50 });
        }
        break;
      }

      case 'room_leave_resp': {
        if (frame.status === 'ok' && frame.room) {
          const r = frame.room;
          void ensureMlsDevice().then(async local => {
            const groupId = local.device.getActiveRoomGroup(r);
            if (groupId) local.device.deleteGroup(groupId);
            else local.device.clearActiveRoomGroup(r);
            roomJoinPackages.current.delete(r.toLocaleLowerCase('en-US'));
            roomExpectedGroups.current.delete(r.toLocaleLowerCase('en-US'));
            await local.persist();
          }).catch(() => undefined);
          setRoomError(null);
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `Left room #${r}`,
            rawType: 'room_leave_resp',
            rawPayload: raw,
            persistence: 'not_applicable',
          });
          setJoinedRooms(prev => prev.filter(rm => rm !== r));
          setRoomMembers(prev => {
            const next = { ...prev };
            delete next[r];
            return next;
          });
        }
        break;
      }

      case 'room_list_resp': {
        if (frame.status === 'ok') {
          if (frame.rooms) setDiscoveredRooms(frame.rooms);
          setTotalRooms(frame.total_rooms ?? frame.count ?? frame.rooms?.length ?? 0);
          setRoomListPage(frame.page ?? 1);
          setRoomListTotalPages(frame.total_pages ?? 1);
          setRoomError(null);
        }
        break;
      }

      case 'room_members_resp': {
        if (frame.status === 'ok' && frame.room && frame.members) {
          const r = frame.room;
          const mbrs = frame.members;
          setRoomMembers(prev => ({ ...prev, [r]: mbrs }));
          setRoomError(null);
        }
        break;
      }

      case 'room_user_joined': {
        if (frame.room && frame.username) {
          const r = frame.room;
          const u = frame.username;
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `${u} joined #${r}`,
            room: r,
            rawType: 'room_user_joined',
            rawPayload: raw,
            persistence: 'not_applicable',
          });
          const roomEvt: RoomLifecycleEvent = {
            id: `rm-evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: 'user_joined',
            room: r,
            username: u,
          };
          setRoomEvents(prev => [roomEvt, ...prev.slice(0, 49)]);
          setRoomMembers(prev => {
            const existing = prev[r] ?? [];
            if (!existing.includes(u)) {
              return { ...prev, [r]: [...existing, u] };
            }
            return prev;
          });
        }
        break;
      }

      case 'room_user_left': {
        if (frame.room && frame.username) {
          const r = frame.room;
          const u = frame.username;
          roomReceiveQueue.current = roomReceiveQueue.current.then(async () => {
            const local = await ensureMlsDevice();
            const groupId = local.device.getActiveRoomGroup(r);
            if (!groupId) return;
            const members = local.device.groupMemberIdentities(groupId).filter(member => member.account === u.toLocaleLowerCase('en-US'));
            if (members.length === 0) return;
            const remaining = local.device.groupMemberIdentities(groupId).filter(member => member.account !== u.toLocaleLowerCase('en-US'));
            local.device.clearActiveRoomGroup(r);
            const roomKey = r.toLocaleLowerCase('en-US');
            roomNeedsRekey.current.set(roomKey, groupId);
            await local.persist();
            const self = local.device.identity;
            const leader = [...remaining].sort((a, b) => `${a.account}\u0000${a.deviceId}`.localeCompare(`${b.account}\u0000${b.deviceId}`))[0];
            if (leader && leader.account === self.account && leader.deviceId === self.deviceId) {
              for (const member of members) {
                const commit = await local.device.removeMember(groupId, member);
                if (!sendFrame({ version: 1, type: 'room_msg_req', id: makeId(), room: r,
                  content: encodeMlsControl({ version: 1, type: 'room_commit', room: r, group_id: groupId, commit: encodePackage(commit) }) })) {
                  throw new Error('Could not distribute the MLS membership-removal commit');
                }
              }
              local.device.setActiveRoomGroup(r, groupId);
              roomNeedsRekey.current.delete(roomKey);
              await local.persist();
            }
          }).catch(error => {
            appendMessage({ kind: 'error', sender: 'encryption', room: r, own: false, persistence: 'failed',
              body: `Room #${r} membership could not be updated securely: ${error instanceof Error ? error.message : 'MLS removal failed'}` });
          });
          appendMessage({
            kind: 'system',
            sender: 'system',
            body: `${u} left #${r}`,
            room: r,
            rawType: 'room_user_left',
            rawPayload: raw,
            persistence: 'not_applicable',
          });
          const roomEvt: RoomLifecycleEvent = {
            id: `rm-evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date(),
            type: 'user_left',
            room: r,
            username: u,
          };
          setRoomEvents(prev => [roomEvt, ...prev.slice(0, 49)]);
          setRoomMembers(prev => {
            const existing = prev[r];
            if (existing) {
              return { ...prev, [r]: existing.filter(m => m !== u) };
            }
            return prev;
          });
        }
        break;
      }

      // ── History response ──────────────────────────────────────────────
      case 'history_resp': {
        if (frame.status === 'ok') {
          const entries = frame.messages ?? [];
          const normalized = entries.map(entry => {
            if (entry.type !== 'direct' && entry.type !== 'room') return entry;
            if (entry.content.startsWith('MLSCTL1:')) return { ...entry, content: '[Encrypted conversation setup record]' };
            if (entry.content.startsWith('MLS1:')) return { ...entry, content: '[Encrypted history: this device cannot yet restore this MLS epoch]' };
            return { ...entry, content: `[Pre-E2EE history] ${entry.content}` };
          });
          void ensureMlsDevice().then(async local => {
            const cachedMessages = await local.getCachedHistory(normalized.map(entry => entry.msg_id));
            const withCachedText = normalized.map(entry => {
              const cached = cachedMessages.get(entry.msg_id);
              return cached ? { ...entry, content: cached.content, from: cached.from, to: cached.to, room: cached.room, timestamp: cached.timestamp } : entry;
            });
            const restored = await Promise.all(withCachedText.map(async entry => {
              const id = entry.attachment?.attachment_id;
              if (!id) return entry;
              const descriptor = await local.getAttachmentSecret(id);
              if (!descriptor) return entry;
              attachmentSecrets.current.set(id, descriptor);
              attachmentWireMetadata.current.set(id, entry.attachment!);
              return {
                ...entry,
                attachment: {
                  ...entry.attachment!, filename: descriptor.filename,
                  mime_type: descriptor.mime_type, category: descriptor.category,
                  size_bytes: descriptor.size_bytes,
                },
              };
            }));
            setHistoryEntries(restored);
          }).catch(() => setHistoryEntries(normalized));
          setHistoryHasMore(Boolean(frame.has_more));
          setHistoryCount(frame.count ?? frame.messages?.length ?? 0);
          setHistoryError(null);
        }
        break;
      }

      // ── Error from server ─────────────────────────────────────────────
      case 'error': {
        const failedReq = corrId ? pendingReqTypes.current.get(corrId) : undefined;
        if (corrId) pendingReqTypes.current.delete(corrId);

        const code = frame.code ?? '';
        const detail = frame.detail ?? 'Server error';

        if (failedReq === 'history_req' ||
            code === 'ERR_CANNOT_MESSAGE_SELF' ||
            code === 'ERR_NOT_IN_ROOM' ||
            code === 'ERR_INVALID_CONVERSATION') {
          setHistoryError(`[${code || 'ERR'}] ${detail}`);
        }

        if ((failedReq && failedReq.startsWith('room_')) ||
            code === 'ERR_ROOM_ALREADY_EXISTS' ||
            code === 'ERR_INVALID_ROOM_NAME' ||
            code === 'ERR_ROOM_NOT_FOUND' ||
            code === 'ERR_ALREADY_IN_ROOM' ||
            (code === 'ERR_NOT_IN_ROOM' && failedReq !== 'history_req')) {
          setRoomError(`[${code || 'ERR'}] ${detail}`);
        }

        if (corrId) {
          const localId = pendingAcks.current.get(corrId);
          if (localId) {
            pendingAcks.current.delete(corrId);
            setMessages(prev =>
              prev.map(m =>
                m.id === localId
                  ? { ...m, status: 'failed', persistence: 'failed', pending: false }
                  : m
              )
            );
          }
        }
        appendMessage({
          kind: 'error',
          sender: 'server',
          body: `[${code || 'ERR'}] ${detail}`,
          own: false,
          rawType: 'error',
          correlationId: corrId,
          rawPayload: raw,
          persistence: 'failed',
        });
        break;
      }

      default:
        break;
    }
  }, [appendMessage, ensureMlsDevice, handleDirectEncryptionFrame, handleRoomEncryptionFrame, recordFrame, sendFrame, setCurrentCall]);

  const startCall = useCallback((peer: string, mode: CallMode): boolean => {
    if (callRef.current || !peer.trim()) return false;
    setCallError(null);
    setCallSignals([]);
    setCurrentCall({ id: 'pending', peer, mode, direction: 'outgoing', status: 'starting' });
    const sent = sendFrame({ version: 1, type: 'call_start', to: peer, mode });
    if (!sent) {
      setCurrentCall(null);
      setCallError('Could not contact the call service.');
    }
    return sent;
  }, [sendFrame, setCurrentCall]);

  const acceptCall = useCallback(() => {
    const current = callRef.current;
    if (!current || current.direction !== 'incoming' || current.status !== 'ringing') return;
    if (sendFrame({ version: 1, type: 'call_accept', call_id: current.id })) {
      setCurrentCall({ ...current, status: 'connecting' });
    }
  }, [sendFrame, setCurrentCall]);

  const rejectCall = useCallback(() => {
    const current = callRef.current;
    if (!current || current.direction !== 'incoming') return;
    sendFrame({ version: 1, type: 'call_reject', call_id: current.id });
    setCurrentCall(null);
  }, [sendFrame, setCurrentCall]);

  const cancelCall = useCallback(() => {
    const current = callRef.current;
    if (!current || current.direction !== 'outgoing' || current.status === 'connecting' || current.status === 'active') return;
    sendFrame({ version: 1, type: 'call_cancel', call_id: current.id });
    setCurrentCall(null);
  }, [sendFrame, setCurrentCall]);

  const endCall = useCallback((errorMessage?: string) => {
    const current = callRef.current;
    if (current && current.id !== 'pending') {
      sendFrame({ version: 1, type: current.status === 'ringing' && current.direction === 'outgoing' ? 'call_cancel' : 'call_end', call_id: current.id });
    }
    setCurrentCall(null);
    if (errorMessage) setCallError(errorMessage);
  }, [sendFrame, setCurrentCall]);

  const markCallActive = useCallback(() => {
    const current = callRef.current;
    if (current && current.status === 'connecting') setCurrentCall({ ...current, status: 'active' });
  }, [setCurrentCall]);

  const sendCallSignal = useCallback((
    callId: string,
    signal: Omit<CallSignal, 'id' | 'callId' | 'from'>
  ): boolean => sendFrame({
    version: 1,
    type: 'call_signal',
    call_id: callId,
    signal_type: signal.signalType,
    ...(signal.description ? { description: signal.description } : {}),
    ...(signal.candidate ? { candidate: signal.candidate } : {}),
  }), [sendFrame]);

  const getIceServers = useCallback(async (): Promise<RTCIceServer[]> => {
    const token = authTokenRef.current;
    const baseUrl = httpBaseUrlRef.current;
    if (!token || !baseUrl) throw new Error('Sign in before starting a call.');
    const response = await fetch(`${baseUrl}/api/calls/ice-config`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Could not load call network configuration.');
    const body = await response.json() as { iceServers?: RTCIceServer[] };
    return Array.isArray(body.iceServers) ? body.iceServers : [];
  }, []);

  const getRoomMeetingMediaKey = useCallback(async (room: string): Promise<{ key: Uint8Array; epoch: number }> => {
    const local = await ensureMlsDevice();
    const groupId = local.device.getActiveRoomGroup(room);
    if (!groupId || !local.device.hasGroup(groupId)) throw new Error(`The end-to-end encrypted MLS room #${room} is not established`);
    return local.device.deriveRoomMediaKey(groupId);
  }, [ensureMlsDevice]);

  const getRoomMeetingCredentials = useCallback(async (room: string): Promise<RoomMeetingCredentials> => {
    const authToken = authTokenRef.current;
    const baseUrl = httpBaseUrlRef.current;
    if (!authToken || !baseUrl) throw new Error('Sign in before joining a meeting.');
    const media = await getRoomMeetingMediaKey(room);
    const response = await fetch(`${baseUrl}/api/rooms/meeting-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ room }),
      cache: 'no-store',
    });
    const body = await response.json() as Partial<RoomMeetingCredentials> & { error?: string };
    if (!response.ok || !body.serverUrl || !body.token || !body.room || !body.participantName) {
      throw new Error(body.error || 'Could not get authorized meeting access.');
    }
    return { serverUrl: body.serverUrl, token: body.token, room: body.room, participantName: body.participantName,
      mediaKey: media.key.slice().buffer as ArrayBuffer, mediaKeyEpoch: media.epoch };
  }, [getRoomMeetingMediaKey]);

  const clearCallError = useCallback(() => setCallError(null), []);

  // ── Connect ───────────────────────────────────────────────────────────
  const connect = useCallback((bridgeUrl: string, loginAs: string, password: string, mode: 'login' | 'register') => {
    const credentials = { username: loginAs, password, mode };
    const makeAuthFrame = () => ({
      version: 1,
      type: credentials.mode === 'register' ? 'account_register_req' : 'login_req',
      id: makeId(),
      username: credentials.username,
      password: credentials.password,
    });

    if (wsRef.current?.readyState === WebSocket.CONNECTING) {
      return;
    }

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      if (!usernameRef.current) {
        sendFrame(makeAuthFrame());
        credentials.password = '';
      }
      return;
    }

    pendingLoginRef.current = credentials;
    mlsRef.current = null;
    mlsInitRef.current = null;
    directHandshakeSent.current.clear();
    directLocalPackages.current.clear();
    directPendingMessages.current.clear();
    roomJoinPackages.current.clear();
    roomExpectedGroups.current.clear();
    roomNeedsRekey.current.clear();
    pendingRoomAdds.current.clear();
    roomReceiveQueue.current = Promise.resolve();
    directReceiveQueue.current = Promise.resolve();
    attachmentSecrets.current.clear();
    attachmentWireMetadata.current.clear();
    seenMsgIds.current.clear();
    pendingAcks.current.clear();

    try {
      const parsedBridgeUrl = new URL(bridgeUrl);
      parsedBridgeUrl.protocol = parsedBridgeUrl.protocol === 'wss:' ? 'https:' : 'http:';
      parsedBridgeUrl.pathname = '';
      parsedBridgeUrl.search = '';
      parsedBridgeUrl.hash = '';
      httpBaseUrlRef.current = parsedBridgeUrl.toString().replace(/\/$/, '');
    } catch {
      httpBaseUrlRef.current = '';
    }

    setStatus('connecting');
    const ws = new WebSocket(bridgeUrl);
    wsRef.current = ws;

    ws.addEventListener('open', () => {
      setStatus('connected');
      setConnectedAt(new Date());
      appendMessage({ kind: 'system', sender: 'system', body: 'Connected to bridge' });

      const credentials = pendingLoginRef.current;
      if (credentials) {
        pendingLoginRef.current = null;
        sendFrame({ version: 1, type: credentials.mode === 'register' ? 'account_register_req' : 'login_req', id: makeId(), username: credentials.username, password: credentials.password });
        credentials.password = '';
      }
    });

    ws.addEventListener('message', (evt: MessageEvent) => {
      const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
      handleFrame(raw);
    });

    ws.addEventListener('close', (evt: CloseEvent) => {
      setStatus('disconnected');
      setConnectedAt(null);
      if (pendingAcks.current.size > 0) {
        const failedIds = new Set(pendingAcks.current.values());
        pendingAcks.current.clear();
        setMessages(prev =>
          prev.map(m => (failedIds.has(m.id) ? { ...m, status: 'failed', persistence: 'failed', pending: false } : m))
        );
      }
      setUsername(null);
      usernameRef.current = null;
      mlsRef.current = null;
      mlsInitRef.current = null;
      directHandshakeSent.current.clear();
      directLocalPackages.current.clear();
      directPendingMessages.current.clear();
      attachmentSecrets.current.clear();
      attachmentWireMetadata.current.clear();
      setCurrentCall(null);
      setCallError(null);
      authTokenRef.current = null;
      pendingLoginRef.current = null;
      appendMessage({
        kind: 'system',
        sender: 'system',
        body: `Disconnected (${evt.code}${evt.reason ? ': ' + evt.reason : ''})`,
      });
      wsRef.current = null;
    });

    ws.addEventListener('error', () => {
      setStatus('error');
      appendMessage({
        kind: 'error',
        sender: 'bridge',
        body: 'WebSocket connection error. Verify bridge is running on the specified URL.',
        own: false,
        persistence: 'failed',
      });
    });
  }, [appendMessage, handleFrame, sendFrame, setCurrentCall]);

  // ── Disconnect ────────────────────────────────────────────────────────
  const disconnect = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN && usernameRef.current) {
      sendFrame({ version: 1, type: 'disconnect_req', id: makeId() });
    }
    setTimeout(() => ws.close(1000, 'User disconnected'), 100);
  }, [sendFrame]);

  // ── Send public message ───────────────────────────────────────────────
  const sendPublic = useCallback((content: string, attachment?: AttachmentMetadata) => {
    const corrId = makeId();
    const payload: Record<string, unknown> = { version: 1, type: 'msg_send', id: corrId, content, to: '', room: '' };
    if (attachment) payload.attachment = attachment;
    const rawPayload = JSON.stringify(payload);
    const localId = appendMessage({
      kind: 'public',
      sender: usernameRef.current ?? 'me',
      body: content,
      attachment,
      own: true,
      pending: true,
      status: 'pending',
      persistence: 'pending',
      correlationId: corrId,
      rawType: 'msg_send',
      rawPayload,
    });
    pendingAcks.current.set(corrId, localId);
    const sent = sendFrame(payload);
    if (!sent) {
      pendingAcks.current.delete(corrId);
      setMessages(prev =>
        prev.map(m => (m.id === localId ? { ...m, status: 'failed', persistence: 'failed', pending: false } : m))
      );
    }
  }, [appendMessage, sendFrame]);

  // ── Send private message ──────────────────────────────────────────────
  const sendPrivate = useCallback((to: string, content: string, attachment?: AttachmentMetadata) => {
    const descriptor = attachment?.attachment_id ? attachmentSecrets.current.get(attachment.attachment_id) : undefined;
    const serverAttachment = attachment?.attachment_id
      ? attachmentWireMetadata.current.get(attachment.attachment_id)
      : undefined;
    const localId = appendMessage({
      kind: 'private',
      sender: usernameRef.current ?? 'me',
      body: content,
      attachment,
      own: true,
      pending: true,
      status: 'pending',
      persistence: 'pending',
      target: to,
      rawType: 'msg_direct_req',
    });
    pendingEncryptedHistory.current.set(localId, {
      id: localId, msg_id: '', type: 'direct', from: usernameRef.current ?? 'me', to,
      content, timestamp: Math.floor(Date.now() / 1000),
      ...(attachment ? { attachment } : {}),
    });
    const fail = (reason: string) => setMessages(prev => prev.map(item => item.id === localId
      ? { ...item, status: 'failed', persistence: 'failed', pending: false, body: `${content}\n\nNot sent: ${reason}` }
      : item));
    if (attachment && (!descriptor || !serverAttachment)) {
      pendingEncryptedHistory.current.delete(localId);
      fail('the encrypted file key is unavailable; the message was not sent');
      return;
    }
    const encryptedPayload: DecryptedDirectPayload = {
      text: content,
      ...(descriptor ? { attachment: descriptor } : {}),
    };
    const account = to.toLocaleLowerCase('en-US');
    void ensureMlsDevice().then(async local => {
      const groupId = local.device.groupIds().find(id => {
        if (!id.startsWith('dm-v1:')) return false;
        try { return (JSON.parse(id.slice('dm-v1:'.length)) as Array<{ account: string }>).some(member => member.account === account); }
        catch { return false; }
      });
      if (groupId) {
        const encrypted = await local.device.encrypt(groupId, JSON.stringify(encryptedPayload));
        await local.persist();
        const corrId = makeId();
        pendingAcks.current.set(corrId, localId);
        setMessages(prev => prev.map(item => item.id === localId ? { ...item, correlationId: corrId } : item));
        if (!sendFrame({ version: 1, type: 'msg_direct_req', id: corrId, to, content: encodeMlsMessage(encrypted),
          ...(serverAttachment ? { attachment: serverAttachment } : {}) })) {
          pendingAcks.current.delete(corrId);
          pendingEncryptedHistory.current.delete(localId);
          fail('connection is unavailable');
        }
        return;
      }
      const queue = directPendingMessages.current.get(account) ?? [];
      queue.push({
        localId, content,
        ...(serverAttachment ? { wireAttachment: serverAttachment } : {}),
        ...(attachment ? { displayAttachment: attachment } : {}),
        ...(descriptor ? { attachmentSecret: descriptor } : {}),
      });
      directPendingMessages.current.set(account, queue);
      if (!directHandshakeSent.current.has(account)) {
        const packageContext = `dm:${account}\u0000*`;
        const ownPackage = local.device.getPendingKeyPackage(packageContext) ?? await local.device.createKeyPackage(packageContext);
        directLocalPackages.current.set(`${account}\u0000*`, ownPackage);
        await local.persist();
        directHandshakeSent.current.add(account);
        const sent = sendFrame({ version: 1, type: 'msg_direct_req', id: makeId(), to,
          content: encodeMlsControl({ version: 1, type: 'key_package',
            device_id: local.device.identity.deviceId,
            fingerprint: local.device.localFingerprint,
            package: encodePackage(ownPackage) }) });
        if (!sent) {
          directHandshakeSent.current.delete(account);
          directLocalPackages.current.delete(`${account}\u0000*`);
        }
      }
    }).catch(error => {
      pendingEncryptedHistory.current.delete(localId);
      fail(error instanceof Error ? error.message : 'encryption setup failed');
    });
  }, [appendMessage, ensureMlsDevice, sendFrame]);

  // ── Room operations ───────────────────────────────────────────────────
  const createRoom = useCallback((room: string) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'room_create_req');
    setRoomError(null);
    sendFrame({ version: 1, type: 'room_create_req', id, room });
  }, [sendFrame]);

  const joinRoom = useCallback((room: string) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'room_join_req');
    setRoomError(null);
    sendFrame({ version: 1, type: 'room_join_req', id, room });
  }, [sendFrame]);

  const leaveRoom = useCallback((room: string) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'room_leave_req');
    setRoomError(null);
    sendFrame({ version: 1, type: 'room_leave_req', id, room });
  }, [sendFrame]);

  const sendRoomMessage = useCallback((room: string, content: string, attachment?: AttachmentMetadata) => {
    const descriptor = attachment?.attachment_id ? attachmentSecrets.current.get(attachment.attachment_id) : undefined;
    const serverAttachment = attachment?.attachment_id ? attachmentWireMetadata.current.get(attachment.attachment_id) : undefined;
    const localId = appendMessage({ kind: 'room', sender: usernameRef.current ?? 'me', body: content, attachment, room,
      own: true, pending: true, status: 'pending', persistence: 'pending', rawType: 'room_msg_req' });
    pendingEncryptedHistory.current.set(localId, {
      id: localId, msg_id: '', type: 'room', from: usernameRef.current ?? 'me', room,
      content, timestamp: Math.floor(Date.now() / 1000), ...(attachment ? { attachment } : {}),
    });
    const fail = (reason: string) => setMessages(prev => prev.map(item => item.id === localId
      ? { ...item, status: 'failed', persistence: 'failed', pending: false, body: `${content}\n\nNot sent: ${reason}` } : item));
    if (attachment && (!descriptor || !serverAttachment)) { pendingEncryptedHistory.current.delete(localId); fail('encrypted attachment key is unavailable'); return; }
    void ensureMlsDevice().then(async local => {
      const groupId = local.device.getActiveRoomGroup(room);
      if (!groupId || !local.device.hasGroup(groupId)) throw new Error(`No established MLS group for room #${room}`);
      const encrypted = await local.device.encrypt(groupId, JSON.stringify({ text: content, ...(descriptor ? { attachment: descriptor } : {}) }));
      await local.persist();
      const corrId = makeId();
      pendingAcks.current.set(corrId, localId);
      setMessages(prev => prev.map(item => item.id === localId ? { ...item, correlationId: corrId } : item));
      if (!sendFrame({ version: 1, type: 'room_msg_req', id: corrId, room, content: encodeMlsMessage(encrypted),
        ...(serverAttachment ? { attachment: serverAttachment } : {}) })) {
        pendingAcks.current.delete(corrId);
        pendingEncryptedHistory.current.delete(localId);
        throw new Error('connection is unavailable');
      }
    }).catch(error => {
      pendingEncryptedHistory.current.delete(localId);
      fail(error instanceof Error ? error.message : 'MLS encryption failed');
    });
  }, [appendMessage, ensureMlsDevice, sendFrame]);

  // ── Attachment HTTP Upload & Authenticated Download ─────────────────────
  const uploadAttachment = useCallback((
    file: File,
    scope: { conversationType: 'public' | 'direct' | 'room'; targetUser?: string; roomName?: string },
    onProgress?: (pct: number) => void,
    signal?: AbortSignal
  ): Promise<AttachmentMetadata> => {
    if ((scope.conversationType === 'direct' && !scope.targetUser) || (scope.conversationType === 'room' && !scope.roomName) || scope.conversationType === 'public') {
      return Promise.reject(new Error('Encrypted attachments require a direct recipient or an end-to-end encrypted room'));
    }
    const token = authTokenRef.current;
    const baseUrl = httpBaseUrlRef.current;
    if (!token || !baseUrl) return Promise.reject(new Error('You must be signed in before uploading attachments'));
    if (signal?.aborted) return Promise.reject(new Error('Upload cancelled'));

    return encryptAttachment(file).then(async ({ ciphertext, descriptor }) => {
      const local = await ensureMlsDevice();
      return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Upload cancelled'));
        return;
      }
      const form = new FormData();
      form.append('conversation_type', scope.conversationType);
      if (scope.targetUser) form.append('target_user', scope.targetUser);
      if (scope.roomName) form.append('room_name', scope.roomName);
      form.append('encrypted', 'true');
      form.append('file', ciphertext, 'encrypted.bin');

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${baseUrl}/api/attachments`, true);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      const onAbort = () => xhr.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
      };
      xhr.onload = () => {
        signal?.removeEventListener('abort', onAbort);
        try {
          const response = JSON.parse(xhr.responseText || '{}') as AttachmentMetadata & { error?: string };
          if (xhr.status < 200 || xhr.status >= 300 || !response.attachment_id) {
            reject(new Error(response.error || `Encrypted attachment upload failed (${xhr.status})`));
            return;
          }
          void local.storeAttachmentSecret(response.attachment_id, descriptor).then(() => {
            attachmentSecrets.current.set(response.attachment_id, descriptor);
            attachmentWireMetadata.current.set(response.attachment_id, response);
            resolve({
              ...response,
              filename: descriptor.filename,
              mime_type: descriptor.mime_type,
              category: descriptor.category,
              size_bytes: descriptor.size_bytes,
            });
          }).catch(reject);
        } catch {
          reject(new Error(`Encrypted attachment upload failed with status ${xhr.status}`));
        }
      };
      xhr.onerror = () => {
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('Network error while uploading encrypted attachment'));
      };
      xhr.onabort = () => {
        signal?.removeEventListener('abort', onAbort);
        reject(new Error('Upload cancelled'));
      };
      xhr.send(form);
      });
    });
  }, [ensureMlsDevice]);

  const fetchAttachmentUrl = useCallback(async (attachmentId: string, download = false): Promise<string> => {
    const token = authTokenRef.current;
    const baseUrl = httpBaseUrlRef.current;
    if (!token || !baseUrl) {
      throw new Error('Authentication required to load attachment');
    }
    const url = `${baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}${download ? '?download=1' : ''}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      let msg = `Failed to load attachment (${resp.status})`;
      try {
        const errJson = (await resp.json()) as { error?: string };
        if (errJson.error) msg = errJson.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const blob = await resp.blob();
    let descriptor = attachmentSecrets.current.get(attachmentId);
    if (!descriptor) {
      const local = await ensureMlsDevice();
      descriptor = await local.getAttachmentSecret(attachmentId);
      if (descriptor) attachmentSecrets.current.set(attachmentId, descriptor);
    }
    if (!descriptor) throw new Error('The attachment key is unavailable on this device');
    const plaintext = await decryptAttachment(blob, descriptor);
    return URL.createObjectURL(plaintext);
  }, [ensureMlsDevice]);

  const requestRoomList = useCallback((page = 1, limit = 50) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'room_list_req');
    sendFrame({ version: 1, type: 'room_list_req', id, page, limit });
  }, [sendFrame]);

  const requestRoomMembers = useCallback((room: string, page = 1, limit = 50) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'room_members_req');
    sendFrame({ version: 1, type: 'room_members_req', id, room, page, limit });
  }, [sendFrame]);

  const clearRoomError = useCallback(() => setRoomError(null), []);

  // ── Queries ───────────────────────────────────────────────────────────
  const requestUserList = useCallback((page = 1, limit = 50) => {
    const id = makeId();
    pendingReqTypes.current.set(id, 'user_list_req');
    sendFrame({ version: 1, type: 'user_list_req', id, page, limit });
  }, [sendFrame]);

  const requestHistory = useCallback((
    conversationType: 'public' | 'direct' | 'room',
    opts?: {
      with?: string;
      room?: string;
      limit?: number;
      before_id?: string;
      after_id?: string;
    }
  ) => {
    const corrId = makeId();
    pendingReqTypes.current.set(corrId, 'history_req');
    setHistoryError(null);
    const payload: Record<string, unknown> = {
      version: 1,
      type: 'history_req',
      id: corrId,
      conversation_type: conversationType,
      limit: opts?.limit ?? 20,
    };
    if (opts?.with) payload.with = opts.with;
    if (opts?.room) payload.room = opts.room;
    if (opts?.before_id) payload.before_id = opts.before_id;
    if (opts?.after_id) payload.after_id = opts.after_id;
    sendFrame(payload);
  }, [sendFrame]);

  const clearHistoryError = useCallback(() => setHistoryError(null), []);

  // ── Raw Frame Sender for Lab / Protocol testing ───────────────────────
  const sendRawFrame = useCallback((raw: string): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const wireBytes = new TextEncoder().encode(raw).length + 1;
    if (wireBytes > MAX_WIRE_FRAME_BYTES) {
      appendMessage({
        kind: 'error',
        sender: 'lab',
        body: `Raw frame exceeds wire limit (${wireBytes} > ${MAX_WIRE_FRAME_BYTES} bytes).`,
        own: false,
        persistence: 'failed',
      });
      return false;
    }
    ws.send(raw);
    setOutboundCount(prev => prev + 1);
    setOutboundBytes(prev => prev + wireBytes);
    recordFrame('out', raw, wireBytes);
    return true;
  }, [appendMessage, recordFrame]);

  const clearMessages = useCallback(() => setMessages([]), []);
  const clearProtocolFrames = useCallback(() => setProtocolFrames([]), []);

  // ── Cleanup on unmount ────────────────────────────────────────────────
  useEffect(() => {
    return () => { wsRef.current?.close(1001, 'Component unmounted'); };
  }, []);

  return {
    status,
    username,
    call,
    callSignals,
    callError,
    onlineUsers,
    totalUsers,
    userListPage,
    userListTotalPages,
    presenceEvents,
    joinedRooms,
    discoveredRooms,
    totalRooms,
    roomListPage,
    roomListTotalPages,
    roomMembers,
    roomEvents,
    roomError,
    messages,
    historyEntries,
    historyHasMore,
    historyCount,
    historyError,
    protocolFrames,
    connectedAt,
    inboundCount,
    outboundCount,
    inboundBytes,
    outboundBytes,
    connect,
    disconnect,
    startCall,
    acceptCall,
    rejectCall,
    cancelCall,
    endCall,
    markCallActive,
    sendCallSignal,
    getIceServers,
    getRoomMeetingCredentials,
    getRoomMeetingMediaKey,
    clearCallError,
    sendPublic,
    sendPrivate,
    uploadAttachment,
    fetchAttachmentUrl,
    createRoom,
    joinRoom,
    leaveRoom,
    sendRoomMessage,
    requestRoomList,
    requestRoomMembers,
    clearRoomError,
    requestUserList,
    requestHistory,
    clearHistoryError,
    clearMessages,
    clearProtocolFrames,
    sendRawFrame,
  };
}
