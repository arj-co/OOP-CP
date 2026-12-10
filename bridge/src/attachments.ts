/**
 * attachments.ts - Secure HTTP multipart/form-data upload and authenticated download service.
 *
 * Stores binary files in storage/attachments/{images,videos,audio,documents,other}/
 * with randomized filenames, SHA-256 checksums, magic-byte + MIME validation,
 * path-traversal protection, and incomplete-upload cleanup.
 */

import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import type { AuthenticatedIdentity } from './auth.js';

export type AttachmentCategory = 'images' | 'videos' | 'audio' | 'documents' | 'other';
export type ConversationScope = 'public' | 'direct' | 'room';

export interface AttachmentRecord {
  attachmentId: string;
  uploaderUserId: number;
  uploaderUsername: string;
  originalFilename: string;
  mimeType: string;
  category: AttachmentCategory;
  sizeBytes: number;
  storageRelPath: string; // Internal only; never exposed to browser clients
  sha256: string;
  createdAt: number;
  conversationType: ConversationScope;
  targetUser?: string;
  roomName?: string;
  msgId?: string;
}

export interface PublicAttachmentMetadata {
  attachment_id: string;
  uploader: string;
  filename: string;
  mime_type: string;
  category: AttachmentCategory;
  size_bytes: number;
  sha256: string;
  created_at: number;
  conversation_type: ConversationScope;
  target_user?: string;
  room_name?: string;
  msg_id?: string;
}

export type DownloadAuthResult =
  | { status: 'ok'; record: AttachmentRecord }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export interface AttachmentAuthorizer {
  registerAttachment(record: AttachmentRecord, identity: AuthenticatedIdentity): Promise<void>;
  authorizeAndGetAttachment(attachmentId: string, identity: AuthenticatedIdentity): Promise<DownloadAuthResult>;
}

export class InMemoryAttachmentAuthorizer implements AttachmentAuthorizer {
  private records = new Map<string, AttachmentRecord>();

  public async registerAttachment(record: AttachmentRecord, _identity: AuthenticatedIdentity): Promise<void> {
    this.records.set(record.attachmentId, record);
  }

  public async authorizeAndGetAttachment(
    attachmentId: string,
    identity: AuthenticatedIdentity
  ): Promise<DownloadAuthResult> {
    const record = this.records.get(attachmentId);
    if (!record) {
      return { status: 'not_found' };
    }
    if (record.uploaderUserId === identity.userId || record.conversationType === 'public') {
      return { status: 'ok', record };
    }
    if (
      record.conversationType === 'direct' &&
      typeof record.targetUser === 'string' &&
      record.targetUser.toLowerCase() === identity.username.toLowerCase()
    ) {
      return { status: 'ok', record };
    }
    return { status: 'forbidden' };
  }
}

const CATEGORIES: AttachmentCategory[] = ['images', 'videos', 'audio', 'documents', 'other'];
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_MULTIPART_PARTS = 5; // file + scope fields + encrypted marker
const MAX_MULTIPART_FIELD_BYTES = 16 * 1024;

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.ps1', '.psm1', '.msi', '.vbs', '.vbe',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.html', '.htm', '.xhtml', '.svg',
  '.php', '.py', '.rb', '.pl', '.jar', '.com', '.scr', '.pif', '.hta', '.wsf',
]);

interface MimeRule {
  category: AttachmentCategory;
  extensions: string[];
  inlineSafe: boolean;
}

const ALLOWED_MIMES: Record<string, MimeRule> = {
  'image/jpeg': { category: 'images', extensions: ['.jpg', '.jpeg'], inlineSafe: true },
  'image/png': { category: 'images', extensions: ['.png'], inlineSafe: true },
  'image/gif': { category: 'images', extensions: ['.gif'], inlineSafe: true },
  'image/webp': { category: 'images', extensions: ['.webp'], inlineSafe: true },
  'video/mp4': { category: 'videos', extensions: ['.mp4'], inlineSafe: true },
  'video/webm': { category: 'videos', extensions: ['.webm'], inlineSafe: true },
  'video/quicktime': { category: 'videos', extensions: ['.mov'], inlineSafe: true },
  'audio/mpeg': { category: 'audio', extensions: ['.mp3'], inlineSafe: true },
  'audio/wav': { category: 'audio', extensions: ['.wav'], inlineSafe: true },
  'audio/x-wav': { category: 'audio', extensions: ['.wav'], inlineSafe: true },
  'audio/ogg': { category: 'audio', extensions: ['.ogg'], inlineSafe: true },
  'audio/webm': { category: 'audio', extensions: ['.weba', '.webm'], inlineSafe: true },
  'audio/mp4': { category: 'audio', extensions: ['.m4a'], inlineSafe: true },
  'application/pdf': { category: 'documents', extensions: ['.pdf'], inlineSafe: false },
  'text/plain': { category: 'documents', extensions: ['.txt', '.md', '.log'], inlineSafe: false },
  'text/csv': { category: 'documents', extensions: ['.csv'], inlineSafe: false },
  'application/json': { category: 'documents', extensions: ['.json'], inlineSafe: false },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    category: 'documents',
    extensions: ['.docx'],
    inlineSafe: false,
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    category: 'documents',
    extensions: ['.xlsx'],
    inlineSafe: false,
  },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    category: 'documents',
    extensions: ['.pptx'],
    inlineSafe: false,
  },
  'application/zip': { category: 'other', extensions: ['.zip'], inlineSafe: false },
  'application/x-zip-compressed': { category: 'other', extensions: ['.zip'], inlineSafe: false },
  'application/octet-stream': { category: 'other', extensions: ['.bin', '.dat'], inlineSafe: false },
};

const EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.weba': 'audio/webm',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.bin': 'application/octet-stream',
  '.dat': 'application/octet-stream',
};

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || 'attachment').replace(/[\r\n\0]/g, '');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  const truncated = cleaned.slice(0, 128);
  return truncated || 'attachment';
}

function hasExecutableSignature(header: Buffer): boolean {
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) return true; // PE/MZ
  if (header.length >= 4 && header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true; // ELF
  if (header.length >= 2 && header[0] === 0x23 && header[1] === 0x21) return true; // #! script
  const headAscii = header.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  if (headAscii.startsWith('<svg') || headAscii.startsWith('<!doctype html') || headAscii.startsWith('<html') || headAscii.startsWith('<script')) {
    return true;
  }
  return false;
}

function matchesMagicBytes(mimeType: string, header: Buffer): boolean {
  if (hasExecutableSignature(header)) {
    return false;
  }
  switch (mimeType) {
    case 'image/jpeg':
      return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    case 'image/png':
      return (
        header.length >= 8 &&
        header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
        header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
      );
    case 'image/gif': {
      const sig = header.subarray(0, 6).toString('ascii');
      return sig === 'GIF87a' || sig === 'GIF89a';
    }
    case 'image/webp':
      return (
        header.length >= 12 &&
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/pdf':
      return header.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'video/mp4':
    case 'video/quicktime':
    case 'audio/mp4':
      return header.length >= 8 && header.subarray(4, 8).toString('ascii') === 'ftyp';
    case 'video/webm':
    case 'audio/webm':
      return header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
    case 'audio/ogg':
      return header.subarray(0, 4).toString('ascii') === 'OggS';
    case 'audio/wav':
    case 'audio/x-wav':
      return (
        header.length >= 12 &&
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'WAVE'
      );
    case 'audio/mpeg':
      return (
        (header.length >= 3 && header.subarray(0, 3).toString('ascii') === 'ID3') ||
        (header.length >= 2 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0)
      );
    case 'application/zip':
    case 'application/x-zip-compressed':
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return (
        header.length >= 4 &&
        header[0] === 0x50 && header[1] === 0x4b &&
        ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06))
      );
    case 'text/plain':
    case 'text/csv':
    case 'application/json': {
      for (let i = 0; i < header.length; i++) {
        if (header[i] === 0x00) return false;
      }
      return true;
    }
    case 'application/octet-stream':
      return true;
    default:
      return false;
  }
}

export function toPublicMetadata(record: AttachmentRecord): PublicAttachmentMetadata {
  return {
    attachment_id: record.attachmentId,
    uploader: record.uploaderUsername,
    filename: record.originalFilename,
    mime_type: record.mimeType,
    category: record.category,
    size_bytes: record.sizeBytes,
    sha256: record.sha256,
    created_at: record.createdAt,
    conversation_type: record.conversationType,
    ...(record.targetUser ? { target_user: record.targetUser } : {}),
    ...(record.roomName ? { room_name: record.roomName } : {}),
    ...(record.msgId ? { msg_id: record.msgId } : {}),
  };
}

class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function parseContentDisposition(headerValue: string): { name?: string; filename?: string } {
  const nameMatch = headerValue.match(/;\s*name="([^"]+)"/i);
  const filenameMatch = headerValue.match(/;\s*filename="([^"]*)"/i);
  return {
    name: nameMatch?.[1],
    filename: filenameMatch?.[1],
  };
}

export class AttachmentService {
  private readonly storageRoot: string;
  private readonly tmpDir: string;
  private readonly maxBytes: number;
  private authorizer: AttachmentAuthorizer;

  constructor(
    storageRoot: string,
    maxBytes: number,
    authorizer: AttachmentAuthorizer = new InMemoryAttachmentAuthorizer()
  ) {
    this.storageRoot = path.resolve(storageRoot);
    this.tmpDir = path.join(this.storageRoot, '.tmp');
    this.maxBytes = maxBytes;
    this.authorizer = authorizer;
    this.ensureDirectories();
  }

  public setAuthorizer(authorizer: AttachmentAuthorizer): void {
    this.authorizer = authorizer;
  }

  public ensureDirectories(): void {
    fs.mkdirSync(this.storageRoot, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
    for (const cat of CATEGORIES) {
      fs.mkdirSync(path.join(this.storageRoot, cat), { recursive: true });
    }
  }

  private resolveSafePath(relPath: string): string {
    const resolved = path.resolve(this.storageRoot, relPath);
    const rootWithSep = this.storageRoot.endsWith(path.sep)
      ? this.storageRoot
      : this.storageRoot + path.sep;
    if (!resolved.startsWith(rootWithSep)) {
      throw new HttpError(403, 'ERR_PATH_TRAVERSAL', 'Invalid storage path');
    }
    return resolved;
  }

  public async handleUpload(
    req: IncomingMessage,
    res: ServerResponse,
    identity: AuthenticatedIdentity
  ): Promise<void> {
    const contentType = req.headers['content-type'] || '';
    const boundaryMatch = contentType.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!boundaryMatch) {
      sendJson(res, 400, { error: 'Expected multipart/form-data with boundary', code: 'ERR_INVALID_CONTENT_TYPE' });
      return;
    }

    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const maxRequestBytes = this.maxBytes + MULTIPART_OVERHEAD_BYTES;
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader) {
      const declaredLen = parseInt(contentLengthHeader, 10);
      if (!isNaN(declaredLen) && declaredLen > maxRequestBytes) {
        req.resume();
        sendJson(res, 413, {
          error: `Attachment exceeds maximum allowed size of ${Math.round(this.maxBytes / (1024 * 1024))} MiB`,
          code: 'ERR_FILE_TOO_LARGE',
        });
        return;
      }
    }

    const tempPath = path.join(this.tmpDir, `${crypto.randomUUID()}.part`);
    let writeStream: fs.WriteStream | null = null;
    let cleanedUp = false;

    const cleanupTemp = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (writeStream) {
        const ws = writeStream;
        writeStream = null;
        await new Promise<void>((resolveClose) => {
          if (ws.closed || ws.destroyed) {
            resolveClose();
            return;
          }
          ws.once('close', () => resolveClose());
          ws.destroy();
        });
      }
      await fs.promises.unlink(tempPath).catch(() => {});
    };

    try {
      const parsed = await this.parseMultipartToTemp(req, boundary, tempPath, (ws) => {
        writeStream = ws;
      });

      if (!parsed.hasFile) {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Missing file field in multipart upload', code: 'ERR_MISSING_FILE' });
        return;
      }

      if (parsed.sizeBytes === 0) {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Uploaded file is empty', code: 'ERR_EMPTY_FILE' });
        return;
      }

      const encrypted = parsed.fields.get('encrypted') === 'true';
      const convRaw = (parsed.fields.get('conversation_type') || 'public').trim().toLowerCase();
      const conversationType: ConversationScope =
        convRaw === 'direct' || convRaw === 'room' ? convRaw : 'public';
      const targetUser = (parsed.fields.get('target_user') || '').trim() || undefined;
      const roomName = (parsed.fields.get('room_name') || '').trim() || undefined;

      if (encrypted && conversationType === 'public') {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Encrypted attachments require a private chat or room', code: 'ERR_ENCRYPTED_ATTACHMENT_SCOPE' });
        return;
      }

      if (conversationType !== 'public' && !encrypted) {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Direct and room attachments must be encrypted before upload', code: 'ERR_E2EE_REQUIRED' });
        return;
      }

      if (conversationType === 'direct' && !targetUser) {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Direct attachment requires target_user', code: 'ERR_MISSING_TARGET' });
        return;
      }
      if (conversationType === 'room' && !roomName) {
        await cleanupTemp();
        sendJson(res, 400, { error: 'Room attachment requires room_name', code: 'ERR_MISSING_ROOM' });
        return;
      }

      const safeName = encrypted ? 'encrypted.bin' : sanitizeFilename(parsed.filename || 'attachment');
      const ext = path.extname(safeName).toLowerCase();
      if (BLOCKED_EXTENSIONS.has(ext)) {
        await cleanupTemp();
        sendJson(res, 415, { error: `File type '${ext}' is not permitted`, code: 'ERR_FORBIDDEN_FILE_TYPE' });
        return;
      }

      let resolvedMime = encrypted ? 'application/octet-stream' : (parsed.partMimeType || '').split(';')[0].trim().toLowerCase();
      if (!encrypted && (!resolvedMime || resolvedMime === 'application/octet-stream')) {
        resolvedMime = EXT_TO_MIME[ext] || resolvedMime || 'application/octet-stream';
      }

      const rule = ALLOWED_MIMES[resolvedMime];
      if (!rule) {
        await cleanupTemp();
        sendJson(res, 415, { error: `Unsupported MIME type: ${resolvedMime}`, code: 'ERR_UNSUPPORTED_MEDIA_TYPE' });
        return;
      }

      if (!encrypted && ext && !rule.extensions.includes(ext)) {
        // Allow octet-stream only for safe unknown extensions not in blocked list
        if (resolvedMime !== 'application/octet-stream') {
          await cleanupTemp();
          sendJson(res, 415, {
            error: `File extension '${ext}' does not match MIME type '${resolvedMime}'`,
            code: 'ERR_MIME_MISMATCH',
          });
          return;
        }
      }

      // Read first 64 bytes for magic-byte / signature verification
      if (!encrypted) {
        const headerBuf = Buffer.alloc(64);
        const fd = await fs.promises.open(tempPath, 'r');
        let bytesRead = 0;
        try {
          const resRead = await fd.read(headerBuf, 0, 64, 0);
          bytesRead = resRead.bytesRead;
        } finally {
          await fd.close();
        }

        if (!matchesMagicBytes(resolvedMime, headerBuf.subarray(0, bytesRead))) {
          await cleanupTemp();
          sendJson(res, 415, {
            error: 'File content does not match declared file type or contains disallowed content',
            code: 'ERR_INVALID_FILE_CONTENT',
          });
          return;
        }
      }

      const attachmentId = crypto.randomUUID();
      const finalExt = ext || rule.extensions[0] || '';
      const randomizedName = `${crypto.randomUUID()}${finalExt}`;
      const storageRelPath = path.join(rule.category, randomizedName);
      const finalPath = this.resolveSafePath(storageRelPath);

      await fs.promises.rename(tempPath, finalPath);
      cleanedUp = true; // Moved successfully

      const record: AttachmentRecord = {
        attachmentId,
        uploaderUserId: identity.userId,
        uploaderUsername: identity.username,
        originalFilename: safeName,
        mimeType: resolvedMime,
        category: rule.category,
        sizeBytes: parsed.sizeBytes,
        storageRelPath,
        sha256: parsed.sha256,
        createdAt: Math.floor(Date.now() / 1000),
        conversationType,
        targetUser,
        roomName,
      };

      try {
        await this.authorizer.registerAttachment(record, identity);
      } catch (err) {
        await fs.promises.unlink(finalPath).catch(() => {});
        throw err;
      }

      sendJson(res, 201, toPublicMetadata(record));
    } catch (err) {
      await cleanupTemp();
      if (err instanceof HttpError) {
        if (err.statusCode === 413) req.resume();
        sendJson(res, err.statusCode, { error: err.message, code: err.code });
        return;
      }
      console.error('[Attachments] Upload error:', err instanceof Error ? err.message : 'Unknown error');
      sendJson(res, 500, { error: 'Failed to store attachment', code: 'ERR_UPLOAD_FAILED' });
    }
  }

  public async handleDownload(
    req: IncomingMessage,
    res: ServerResponse,
    identity: AuthenticatedIdentity,
    attachmentId: string,
    forceDownload: boolean
  ): Promise<void> {
    if (!/^[a-f0-9-]{8,64}$/i.test(attachmentId)) {
      sendJson(res, 400, { error: 'Invalid attachment ID', code: 'ERR_INVALID_ATTACHMENT_ID' });
      return;
    }

    const authResult = await this.authorizer.authorizeAndGetAttachment(attachmentId, identity);
    if (authResult.status === 'not_found') {
      sendJson(res, 404, { error: 'Attachment not found', code: 'ERR_ATTACHMENT_NOT_FOUND' });
      return;
    }
    if (authResult.status === 'forbidden') {
      sendJson(res, 403, { error: 'You are not authorized to access this attachment', code: 'ERR_FORBIDDEN' });
      return;
    }
    const record = authResult.record;

    let filePath: string;
    try {
      filePath = this.resolveSafePath(record.storageRelPath);
    } catch {
      sendJson(res, 403, { error: 'Access denied', code: 'ERR_PATH_TRAVERSAL' });
      return;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      sendJson(res, 404, { error: 'Attachment file is missing from server storage', code: 'ERR_FILE_MISSING' });
      return;
    }

    if (!stat.isFile() || stat.size !== record.sizeBytes) {
      sendJson(res, 500, { error: 'Attachment file is corrupted or size mismatch', code: 'ERR_FILE_CORRUPTED' });
      return;
    }

    const rule = ALLOWED_MIMES[record.mimeType];
    const dispositionType = !forceDownload && rule?.inlineSafe ? 'inline' : 'attachment';
    const safeDispName = sanitizeFilename(record.originalFilename).replace(/"/g, '_');

    res.writeHead(200, {
      'Content-Type': record.mimeType,
      'Content-Length': String(stat.size),
      'Content-Disposition': `${dispositionType}; filename="${safeDispName}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'X-Attachment-Id': record.attachmentId,
    });

    const readStream = fs.createReadStream(filePath);
    readStream.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Failed to read attachment file', code: 'ERR_READ_FAILED' });
      } else {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        readStream.destroy();
      }
    });
    readStream.pipe(res);
  }

  private parseMultipartToTemp(
    req: IncomingMessage,
    boundary: string,
    tempPath: string,
    onStreamOpen: (ws: fs.WriteStream) => void
  ): Promise<{
    hasFile: boolean;
    filename: string;
    partMimeType: string;
    sizeBytes: number;
    sha256: string;
    fields: Map<string, string>;
  }> {
    return new Promise((resolve, reject) => {
      const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1');
      const crlfBoundaryBuf = Buffer.from(`\r\n--${boundary}`, 'latin1');
      const headerSep = Buffer.from('\r\n\r\n', 'latin1');

      let buffer = Buffer.alloc(0);
      let state: 'preamble' | 'headers' | 'field_body' | 'file_body' | 'done' = 'preamble';
      let currentFieldName = '';
      let currentFilename = '';
      let currentPartMime = '';
      let currentFieldChunks: Buffer[] = [];
      const fields = new Map<string, string>();

      let hasFile = false;
      let partCount = 0;
      let requestBytes = 0;
      let fileBytes = 0;
      const hash = crypto.createHash('sha256');
      let fileStream: fs.WriteStream | null = null;
      let settled = false;
      let processingChain: Promise<void> = Promise.resolve();

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        req.pause();
        reject(err);
      };

      const finishFileWrite = (): Promise<void> => {
        return new Promise((resEnd, rejEnd) => {
          if (!fileStream) {
            resEnd();
            return;
          }
          const ws = fileStream;
          fileStream = null;
          ws.end(() => resEnd());
          ws.on('error', rejEnd);
        });
      };

      const writeFileBytes = (chunk: Buffer): boolean => {
        if (chunk.length === 0) return true;
        fileBytes += chunk.length;
        if (fileBytes > this.maxBytes) {
          fail(
            new HttpError(
              413,
              'ERR_FILE_TOO_LARGE',
              `Attachment exceeds maximum allowed size of ${Math.round(this.maxBytes / (1024 * 1024))} MiB`
            )
          );
          return false;
        }
        hash.update(chunk);
        if (fileStream) {
          fileStream.write(chunk);
        }
        return true;
      };

      const processBuffer = async () => {
        while (!settled && state !== 'done') {
          if (state === 'preamble') {
            const idx = buffer.indexOf(boundaryBuf);
            if (idx === -1) {
              if (buffer.length > boundaryBuf.length) {
                buffer = buffer.subarray(buffer.length - boundaryBuf.length);
              }
              return;
            }
            const afterBoundaryIdx = idx + boundaryBuf.length;
            if (buffer.length < afterBoundaryIdx + 2) {
              return;
            }
            if (buffer[afterBoundaryIdx] === 0x2d && buffer[afterBoundaryIdx + 1] === 0x2d) {
              state = 'done';
              return;
            }
            if (buffer[afterBoundaryIdx] === 0x0d && buffer[afterBoundaryIdx + 1] === 0x0a) {
              buffer = buffer.subarray(afterBoundaryIdx + 2);
              state = 'headers';
              continue;
            }
            fail(new HttpError(400, 'ERR_MALFORMED_MULTIPART', 'Malformed multipart boundary'));
            return;
          }

          if (state === 'headers') {
            const sepIdx = buffer.indexOf(headerSep);
            if (sepIdx === -1) {
              if (buffer.length > 16 * 1024) {
                fail(new HttpError(400, 'ERR_MALFORMED_MULTIPART', 'Multipart part headers too large'));
              }
              return;
            }
            const headerStr = buffer.subarray(0, sepIdx).toString('utf8');
            buffer = buffer.subarray(sepIdx + headerSep.length);

            partCount += 1;
            if (partCount > MAX_MULTIPART_PARTS) {
              fail(new HttpError(400, 'ERR_TOO_MANY_PARTS', 'Multipart upload contains too many parts'));
              return;
            }

            currentFieldName = '';
            currentFilename = '';
            currentPartMime = '';
            for (const line of headerStr.split('\r\n')) {
              const colon = line.indexOf(':');
              if (colon === -1) continue;
              const key = line.slice(0, colon).trim().toLowerCase();
              const val = line.slice(colon + 1).trim();
              if (key === 'content-disposition') {
                const disp = parseContentDisposition(val);
                currentFieldName = disp.name || '';
                if (disp.filename !== undefined) {
                  currentFilename = disp.filename;
                }
              } else if (key === 'content-type') {
                currentPartMime = val;
              }
            }

            if (currentFieldName === 'file' || currentFilename) {
              if (hasFile) {
                fail(new HttpError(400, 'ERR_MULTIPLE_FILES', 'Only one file per upload is supported'));
                return;
              }
              hasFile = true;
              fileStream = fs.createWriteStream(tempPath, { flags: 'wx' });
              fileStream.on('error', (err) => fail(err));
              onStreamOpen(fileStream);
              state = 'file_body';
            } else {
              currentFieldChunks = [];
              state = 'field_body';
            }
            continue;
          }

          if (state === 'field_body') {
            const bIdx = buffer.indexOf(crlfBoundaryBuf);
            if (bIdx === -1) {
              const safeKeep = crlfBoundaryBuf.length + 2;
              if (buffer.length > safeKeep) {
                const flushLen = buffer.length - safeKeep;
                currentFieldChunks.push(buffer.subarray(0, flushLen));
                buffer = buffer.subarray(flushLen);
                const totalFieldLen = currentFieldChunks.reduce((acc, c) => acc + c.length, 0);
                if (totalFieldLen > MAX_MULTIPART_FIELD_BYTES) {
                  fail(new HttpError(400, 'ERR_FIELD_TOO_LARGE', 'Form field exceeds size limit'));
                  return;
                }
              }
              return;
            }
            const fieldLength = currentFieldChunks.reduce((acc, c) => acc + c.length, 0) + bIdx;
            if (fieldLength > MAX_MULTIPART_FIELD_BYTES) {
              fail(new HttpError(400, 'ERR_FIELD_TOO_LARGE', 'Form field exceeds size limit'));
              return;
            }
            currentFieldChunks.push(buffer.subarray(0, bIdx));
            const val = Buffer.concat(currentFieldChunks).toString('utf8');
            if (currentFieldName) {
              fields.set(currentFieldName, val);
            }
            const afterBoundary = bIdx + crlfBoundaryBuf.length;
            if (buffer.length < afterBoundary + 2) {
              buffer = buffer.subarray(bIdx);
              return;
            }
            if (buffer[afterBoundary] === 0x2d && buffer[afterBoundary + 1] === 0x2d) {
              state = 'done';
              return;
            }
            buffer = buffer.subarray(afterBoundary + 2);
            state = 'headers';
            continue;
          }

          if (state === 'file_body') {
            const bIdx = buffer.indexOf(crlfBoundaryBuf);
            if (bIdx === -1) {
              const safeKeep = crlfBoundaryBuf.length + 2;
              if (buffer.length > safeKeep) {
                const flushLen = buffer.length - safeKeep;
                if (!writeFileBytes(buffer.subarray(0, flushLen))) return;
                buffer = buffer.subarray(flushLen);
              }
              return;
            }
            if (!writeFileBytes(buffer.subarray(0, bIdx))) return;
            await finishFileWrite();

            const afterBoundary = bIdx + crlfBoundaryBuf.length;
            if (buffer.length < afterBoundary + 2) {
              buffer = buffer.subarray(bIdx);
              return;
            }
            if (buffer[afterBoundary] === 0x2d && buffer[afterBoundary + 1] === 0x2d) {
              state = 'done';
              return;
            }
            buffer = buffer.subarray(afterBoundary + 2);
            state = 'headers';
            continue;
          }
        }
      };

      req.on('aborted', () => {
        fail(new HttpError(499, 'ERR_UPLOAD_ABORTED', 'Upload was aborted by the client'));
      });

      req.on('error', (err) => {
        fail(err);
      });

      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        requestBytes += chunk.length;
        if (requestBytes > this.maxBytes + MULTIPART_OVERHEAD_BYTES) {
          fail(
            new HttpError(
              413,
              'ERR_REQUEST_TOO_LARGE',
              `Upload request exceeds maximum allowed size of ${Math.round((this.maxBytes + MULTIPART_OVERHEAD_BYTES) / (1024 * 1024))} MiB`
            )
          );
          return;
        }
        buffer = Buffer.concat([buffer, chunk]);
        req.pause();
        processingChain = processingChain
          .then(() => processBuffer())
          .then(() => {
            if (!settled) req.resume();
          })
          .catch((err) => fail(err));
      });

      req.on('end', () => {
        if (settled) return;
        processingChain = processingChain
          .then(() => processBuffer())
          .then(async () => {
            if (settled) return;
            if (state !== 'done') {
              await finishFileWrite().catch(() => {});
              fail(new HttpError(400, 'ERR_INCOMPLETE_UPLOAD', 'Incomplete multipart upload'));
              return;
            }
            await finishFileWrite();
            settled = true;
            resolve({
              hasFile,
              filename: currentFilename,
              partMimeType: currentPartMime,
              sizeBytes: fileBytes,
              sha256: hash.digest('hex'),
              fields,
            });
          })
          .catch((err) => fail(err));
      });
    });
  }
}
