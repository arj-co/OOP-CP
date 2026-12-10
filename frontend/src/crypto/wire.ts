/** Versioned envelopes carried in the existing opaque message `content` field. */

const MESSAGE_PREFIX = 'MLS1:';
const CONTROL_PREFIX = 'MLSCTL1:';
const MAX_ENCODED_BYTES = 12 * 1024;

export type MlsControl =
  | { version: 1; type: 'key_package'; device_id: string; fingerprint: string; package: string }
  | { version: 1; type: 'welcome'; group_id: string; inviter_device_id: string; inviter_package: string; welcome: string }
  | { version: 1; type: 'commit'; group_id: string; commit: string }
  | { version: 1; type: 'key_package_request'; device_id: string }
  | { version: 1; type: 'room_key_package_request'; room: string; device_id: string; fingerprint: string; package: string }
  | { version: 1; type: 'room_key_package'; room: string; group_id: string; device_id: string; fingerprint: string; package: string }
  | { version: 1; type: 'room_join_verified'; room: string; group_id: string; device_id: string }
  | { version: 1; type: 'room_commit'; room: string; group_id: string; commit: string }
  | { version: 1; type: 'room_welcome'; room: string; group_id: string; target_account: string; target_device_id: string; inviter_device_id: string; inviter_package: string; welcome: string };

function toBase64(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

export function encodeMlsMessage(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_ENCODED_BYTES) throw new Error('MLS packet exceeds the supported payload limit');
  return MESSAGE_PREFIX + toBase64(bytes);
}

export function decodeMlsMessage(content: string): Uint8Array | null {
  if (!content.startsWith(MESSAGE_PREFIX)) return null;
  const payload = content.slice(MESSAGE_PREFIX.length);
  if (!payload || payload.length > MAX_ENCODED_BYTES * 2) throw new Error('Invalid MLS message envelope size');
  const decoded = fromBase64(payload);
  if (decoded.byteLength > MAX_ENCODED_BYTES) throw new Error('MLS packet exceeds the supported payload limit');
  return decoded;
}

export function encodeMlsControl(control: MlsControl): string {
  const encoded = toBase64(new TextEncoder().encode(JSON.stringify(control)));
  if (encoded.length > MAX_ENCODED_BYTES * 2) throw new Error('MLS control envelope exceeds the supported payload limit');
  return CONTROL_PREFIX + encoded;
}

export function decodeMlsControl(content: string): MlsControl | null {
  if (!content.startsWith(CONTROL_PREFIX)) return null;
  const payload = content.slice(CONTROL_PREFIX.length);
  if (!payload || payload.length > MAX_ENCODED_BYTES * 2) throw new Error('Invalid MLS control envelope size');
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(payload)));
  if (!value || typeof value !== 'object' || (value as { version?: unknown }).version !== 1) {
    throw new Error('Unsupported MLS control envelope');
  }
  const packet = value as Record<string, unknown>;
  const requireString = (field: string): string => {
    const fieldValue = packet[field];
    if (typeof fieldValue !== 'string' || fieldValue.length === 0) {
      throw new Error(`MLS control packet has invalid ${field}`);
    }
    return fieldValue;
  };
  switch (packet.type) {
    case 'key_package':
      return { version: 1, type: 'key_package', device_id: requireString('device_id'), fingerprint: requireString('fingerprint'), package: requireString('package') };
    case 'welcome':
      return { version: 1, type: 'welcome', group_id: requireString('group_id'), inviter_device_id: requireString('inviter_device_id'), inviter_package: requireString('inviter_package'), welcome: requireString('welcome') };
    case 'commit':
      return { version: 1, type: 'commit', group_id: requireString('group_id'), commit: requireString('commit') };
    case 'key_package_request':
      return { version: 1, type: 'key_package_request', device_id: requireString('device_id') };
    case 'room_key_package_request':
      return { version: 1, type: 'room_key_package_request', room: requireString('room'), device_id: requireString('device_id'), fingerprint: requireString('fingerprint'), package: requireString('package') };
    case 'room_key_package':
      return { version: 1, type: 'room_key_package', room: requireString('room'), group_id: requireString('group_id'), device_id: requireString('device_id'), fingerprint: requireString('fingerprint'), package: requireString('package') };
    case 'room_join_verified':
      return { version: 1, type: 'room_join_verified', room: requireString('room'), group_id: requireString('group_id'), device_id: requireString('device_id') };
    case 'room_commit':
      return { version: 1, type: 'room_commit', room: requireString('room'), group_id: requireString('group_id'), commit: requireString('commit') };
    case 'room_welcome':
      return { version: 1, type: 'room_welcome', room: requireString('room'), group_id: requireString('group_id'), target_account: requireString('target_account'), target_device_id: requireString('target_device_id'), inviter_device_id: requireString('inviter_device_id'), inviter_package: requireString('inviter_package'), welcome: requireString('welcome') };
    default:
      throw new Error('Unknown MLS control packet');
  }
}

export function isMlsEnvelope(content: string): boolean {
  return content.startsWith(MESSAGE_PREFIX) || content.startsWith(CONTROL_PREFIX);
}
