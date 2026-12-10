/**
 * MediaLightbox.tsx — Full-screen preview modal for images and videos.
 */
import { useEffect } from 'react';
import type { AttachmentMetadata } from '../types';
import { IcClose, IcDownload } from './icons';
import { formatFileSize } from '../utils/format';

interface MediaLightboxProps {
  attachment: AttachmentMetadata;
  url: string;
  onDownload: () => void;
  onClose: () => void;
}

export default function MediaLightbox({
  attachment,
  url,
  onDownload,
  onClose,
}: MediaLightboxProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={attachment.filename}
      onClick={onClose}
    >
      <div className="lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-title">
          <span>{attachment.filename}</span>
          <span className="lightbox-size">{formatFileSize(attachment.size_bytes)}</span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn btn-ghost btn-icon lightbox-btn"
            onClick={onDownload}
            title="Download"
            aria-label="Download"
          >
            <IcDownload size={16} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon lightbox-btn"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close preview"
          >
            <IcClose size={16} />
          </button>
        </div>
      </div>

      <div className="lightbox-stage" onClick={(e) => e.stopPropagation()}>
        {attachment.category === 'images' ? (
          <img src={url} alt={attachment.filename} className="lightbox-media" />
        ) : (
          <video src={url} controls autoPlay playsInline className="lightbox-media" />
        )}
      </div>
    </div>
  );
}
