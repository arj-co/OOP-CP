/** ComposeBar.tsx — Bottom message input with attachment picker, camera capture, preview, and upload progress. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ChangeEvent } from 'react';
import type { AttachmentMetadata, ChatContext } from '../types';
import { IcClose, IcFile, IcPaperclip, IcSend, IcSmile } from './icons';
import CameraCaptureModal, { type CameraCaptureMode } from './CameraCaptureModal';
import { formatFileSize } from '../utils/format';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '🎉', '👏', '🔥', '🙌', '😊', '🙏', '✨', '🚀', '👀'] as const;

const MAX_CLIENT_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB

interface ComposeBarProps {
  context: ChatContext;
  onSend: (body: string, attachment?: AttachmentMetadata) => void;
  onUploadAttachment: (
    file: File,
    scope: { conversationType: 'public' | 'direct' | 'room'; targetUser?: string; roomName?: string },
    onProgress?: (pct: number) => void,
    signal?: AbortSignal
  ) => Promise<AttachmentMetadata>;
  disabled?: boolean;
}

function placeholderFor(ctx: ChatContext): string {
  switch (ctx.type) {
    case 'global':
      return 'Broadcast to everyone…';
    case 'room':
      return `Message #${ctx.room}…`;
    case 'dm':
      return `Message ${ctx.peer}…`;
  }
}

function scopeFromContext(ctx: ChatContext): {
  conversationType: 'public' | 'direct' | 'room';
  targetUser?: string;
  roomName?: string;
} {
  switch (ctx.type) {
    case 'global':
      return { conversationType: 'public' };
    case 'dm':
      return { conversationType: 'direct', targetUser: ctx.peer };
    case 'room':
      return { conversationType: 'room', roomName: ctx.room };
  }
}

export default function ComposeBar({
  context,
  onSend,
  onUploadAttachment,
  disabled,
}: ComposeBarProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [menuOpen, setMenuOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraMode, setCameraMode] = useState<CameraCaptureMode>('photo');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const isImagePreview = !!selectedFile && selectedFile.type.startsWith('image/');
  const isVideoPreview = !!selectedFile && selectedFile.type.startsWith('video/');

  const previewUrl = useMemo(() => {
    if (!selectedFile || (!selectedFile.type.startsWith('image/') && !selectedFile.type.startsWith('video/'))) {
      return null;
    }
    return URL.createObjectURL(selectedFile);
  }, [selectedFile]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const clearAttachment = () => {
    if (uploading && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setSelectedFile(null);
    setUploading(false);
    setProgress(0);
    setUploadError(null);
  };

  const attachFile = (file: File) => {
    setUploadError(null);
    setMenuOpen(false);
    if (file.size === 0) {
      setUploadError('Selected file is empty.');
      return;
    }
    if (file.size > MAX_CLIENT_ATTACHMENT_BYTES) {
      setUploadError(
        `File "${file.name}" (${formatFileSize(file.size)}) exceeds the 25 MiB limit.`
      );
      return;
    }
    setSelectedFile(file);
    setProgress(0);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) attachFile(file);
  };

  const send = async () => {
    if (uploading || disabled) return;
    const ta = textareaRef.current;
    const body = ta ? ta.value.trim() : '';

    if (!body && !selectedFile) return;

    if (!selectedFile) {
      onSend(body);
      if (ta) {
        ta.value = '';
        ta.style.height = 'auto';
      }
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setUploading(true);
    setProgress(0);
    setUploadError(null);

    try {
      const metadata = await onUploadAttachment(
        selectedFile,
        scopeFromContext(context),
        (pct) => setProgress(pct),
        controller.signal
      );
      abortRef.current = null;
      setUploading(false);
      setSelectedFile(null);
      setProgress(0);
      if (ta) {
        ta.value = '';
        ta.style.height = 'auto';
      }
      onSend(body, metadata);
    } catch (err) {
      abortRef.current = null;
      setUploading(false);
      setProgress(0);
      setUploadError(err instanceof Error ? err.message : 'Upload failed');
    }
  };

  const insertEmoji = (emoji: string) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + emoji + ta.value.slice(end);
    const nextPos = start + emoji.length;
    ta.setSelectionRange(nextPos, nextPos);
    ta.focus();
    setEmojiOpen(false);
  };

  const handleKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  const handleInput = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
  };

  return (
    <div className="compose-bar">
      {uploadError && (
        <div className="compose-attachment-error" role="alert">
          <span>{uploadError}</span>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => setUploadError(null)}
            aria-label="Dismiss upload error"
          >
            <IcClose size={12} />
          </button>
        </div>
      )}

      {selectedFile && (
        <div className="compose-attachment-preview">
          {previewUrl && isImagePreview ? (
            <img src={previewUrl} alt={selectedFile.name} className="compose-attachment-thumb" />
          ) : previewUrl && isVideoPreview ? (
            <video src={previewUrl} muted playsInline className="compose-attachment-thumb" />
          ) : (
            <div className="compose-attachment-icon">
              <IcFile size={18} />
            </div>
          )}
          <div className="compose-attachment-info">
            <div className="compose-attachment-name">{selectedFile.name}</div>
            <div className="compose-attachment-meta">
              {formatFileSize(selectedFile.size)}
              {uploading ? ` · Uploading ${progress}%` : ' · Ready to send'}
            </div>
            {uploading && (
              <div className="compose-progress-track">
                <div className="compose-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={clearAttachment}
            title={uploading ? 'Cancel upload' : 'Remove attachment'}
            aria-label={uploading ? 'Cancel upload' : 'Remove attachment'}
          >
            <IcClose size={14} />
          </button>
        </div>
      )}

      <div className="compose-bar__inner" style={{ position: 'relative' }}>
        {menuOpen && (
          <div className="compose-attach-menu" role="menu">
            <button
              type="button"
              className="compose-attach-menu__item"
              onClick={() => { setMenuOpen(false); galleryInputRef.current?.click(); }}
            >
              Gallery (Photos &amp; Videos)
            </button>
            <button
              type="button"
              className="compose-attach-menu__item"
              onClick={() => { setMenuOpen(false); setCameraMode('photo'); setCameraOpen(true); }}
            >
              Take Photo (Camera)
            </button>
            <button
              type="button"
              className="compose-attach-menu__item"
              onClick={() => { setMenuOpen(false); setCameraMode('video'); setCameraOpen(true); }}
            >
              Record Video (Camera)
            </button>
            <button
              type="button"
              className="compose-attach-menu__item"
              onClick={() => { setMenuOpen(false); fileInputRef.current?.click(); }}
            >
              Document, Audio or File
            </button>
          </div>
        )}

        {emojiOpen && (
          <div className="compose-emoji-menu" role="menu" aria-label="Insert emoji">
            {QUICK_EMOJIS.map((em) => (
              <button
                key={em}
                type="button"
                className="compose-emoji-btn"
                onClick={() => insertEmoji(em)}
              >
                {em}
              </button>
            ))}
          </div>
        )}

        <button
          id="attach-btn"
          type="button"
          className="btn btn-ghost btn-icon compose-bar__tool"
          onClick={() => { setEmojiOpen(false); setMenuOpen(v => !v); }}
          disabled={disabled || uploading}
          title="Attach photo, video, camera, or file"
          aria-label="Attach"
        >
          <IcPaperclip size={16} />
        </button>

        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*,video/*"
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,video/*,audio/*,.pdf,.txt,.csv,.json,.md,.log,.docx,.xlsx,.pptx,.zip"
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />

        <textarea
          id="compose-input"
          ref={textareaRef}
          className="compose-bar__input"
          placeholder={placeholderFor(context)}
          rows={1}
          disabled={disabled || uploading}
          onKeyDown={handleKey}
          onInput={handleInput}
          aria-label="Compose message"
        />
        <button
          id="emoji-btn"
          type="button"
          className="btn btn-ghost btn-icon compose-bar__tool"
          onClick={() => { setMenuOpen(false); setEmojiOpen(v => !v); }}
          disabled={disabled || uploading}
          title="Insert emoji"
          aria-label="Insert emoji"
        >
          <IcSmile size={16} />
        </button>
        <button
          id="send-btn"
          type="button"
          className="compose-bar__send"
          onClick={() => void send()}
          disabled={disabled || uploading}
          aria-label="Send message"
          title="Send (Enter)"
        >
          <IcSend size={15} />
        </button>
      </div>
      <div className="text-xs text-secondary" style={{ marginTop: 5, paddingLeft: 4 }}>
        Press Enter to send · Shift+Enter for new line · Max 25 MiB per attachment
      </div>

      {cameraOpen && (
        <CameraCaptureModal
          initialMode={cameraMode}
          onCapture={attachFile}
          onClose={() => setCameraOpen(false)}
        />
      )}
    </div>
  );
}
