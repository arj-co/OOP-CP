/**
 * AttachmentCard.tsx — Renders received/sent attachment previews and authenticated downloads.
 * Fetches media via Authorization: Bearer <token> into an object URL so tokens never appear in URLs.
 */
import { useEffect, useState } from 'react';
import type { AttachmentMetadata } from '../types';
import { IcDownload, IcFile } from './icons';
import { formatFileSize } from '../utils/format';

interface AttachmentCardProps {
  attachment: AttachmentMetadata;
  fetchAttachmentUrl: (attachmentId: string, download?: boolean) => Promise<string>;
  onOpenLightbox?: (attachment: AttachmentMetadata, url: string) => void;
}

export default function AttachmentCard({
  attachment,
  fetchAttachmentUrl,
  onOpenLightbox,
}: AttachmentCardProps) {
  const [loaded, setLoaded] = useState<{ id: string; url: string | null; error: string | null }>({
    id: '',
    url: null,
    error: null,
  });
  const [downloading, setDownloading] = useState(false);

  const isPreviewable =
    attachment.category === 'images' ||
    attachment.category === 'videos' ||
    attachment.category === 'audio';

  useEffect(() => {
    if (!isPreviewable) return;
    let active = true;
    let createdUrl: string | null = null;

    fetchAttachmentUrl(attachment.attachment_id, false)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setLoaded({ id: attachment.attachment_id, url, error: null });
      })
      .catch((err) => {
        if (!active) return;
        setLoaded({
          id: attachment.attachment_id,
          url: null,
          error: err instanceof Error ? err.message : 'Failed to load attachment',
        });
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachment.attachment_id, isPreviewable, fetchAttachmentUrl]);

  const isCurrent = loaded.id === attachment.attachment_id;
  const blobUrl = isCurrent ? loaded.url : null;
  const error = isCurrent ? loaded.error : null;
  const loading = isPreviewable && !isCurrent;

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const url = await fetchAttachmentUrl(attachment.attachment_id, true);
      const a = document.createElement('a');
      a.href = url;
      a.download = attachment.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setLoaded({
        id: attachment.attachment_id,
        url: blobUrl,
        error: err instanceof Error ? err.message : 'Download failed',
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="attachment-card">
      {attachment.category === 'images' && (
        <div className="attachment-card__media">
          {loading && <div className="attachment-card__loading">Loading image…</div>}
          {blobUrl && (
            <button
              type="button"
              className="attachment-card__img-btn"
              onClick={() => onOpenLightbox?.(attachment, blobUrl)}
              title="View full screen"
            >
              <img
                src={blobUrl}
                alt={attachment.filename}
                className="attachment-card__image"
              />
            </button>
          )}
        </div>
      )}

      {attachment.category === 'videos' && (
        <div className="attachment-card__media">
          {loading && <div className="attachment-card__loading">Loading video…</div>}
          {blobUrl && (
            <video
              src={blobUrl}
              controls
              playsInline
              preload="metadata"
              className="attachment-card__video"
            />
          )}
        </div>
      )}

      {attachment.category === 'audio' && (
        <div className="attachment-card__media">
          {loading && <div className="attachment-card__loading">Loading audio…</div>}
          {blobUrl && (
            <audio src={blobUrl} controls preload="metadata" className="attachment-card__audio" />
          )}
        </div>
      )}

      {error && (
        <div className="attachment-card__error" role="alert">
          {error}
        </div>
      )}

      <div className="attachment-card__footer">
        <div className="attachment-card__meta">
          <IcFile size={14} />
          <span className="attachment-card__name" title={attachment.filename}>
            {attachment.filename}
          </span>
          <span className="attachment-card__size">{formatFileSize(attachment.size_bytes)}</span>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon attachment-card__dl"
          onClick={handleDownload}
          disabled={downloading}
          title={`Download ${attachment.filename}`}
          aria-label={`Download ${attachment.filename}`}
        >
          <IcDownload size={14} />
        </button>
      </div>
    </div>
  );
}
