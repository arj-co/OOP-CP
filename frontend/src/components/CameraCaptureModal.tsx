/**
 * CameraCaptureModal.tsx — Captures photographs or records videos using browser
 * MediaDevices (getUserMedia) and MediaRecorder APIs, with front/rear camera switching,
 * pause/resume, live duration timer, 25 MiB guard, preview, and file-input fallback.
 */
import { useEffect, useRef, useState, useCallback, type ChangeEvent } from 'react';
import { IcCamera, IcClose } from './icons';
import { formatFileSize } from '../utils/format';

export type CameraCaptureMode = 'photo' | 'video';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB

const VIDEO_MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
];

function pickSupportedVideoMime(): string | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return null;
  }
  for (const mime of VIDEO_MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return ''; // Browser default if none of the explicit candidates matched
}

function extensionForVideoMime(mime: string): string {
  const base = mime.split(';')[0].trim().toLowerCase();
  if (base === 'video/mp4') return '.mp4';
  return '.webm';
}

function formatDuration(totalSec: number): string {
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface CameraCaptureModalProps {
  initialMode?: CameraCaptureMode;
  onCapture: (file: File) => void;
  onClose: () => void;
}

export default function CameraCaptureModal({
  initialMode = 'photo',
  onCapture,
  onClose,
}: CameraCaptureModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordedBytesRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);
  const fallbackInputRef = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<CameraCaptureMode>(initialMode);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);

  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [canPause, setCanPause] = useState(false);

  const [capturedUrl, setCapturedUrl] = useState<string | null>(null);
  const [capturedFile, setCapturedFile] = useState<File | null>(null);
  const [capturedKind, setCapturedKind] = useState<CameraCaptureMode>(initialMode);
  const [sizeError, setSizeError] = useState<string | null>(null);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopStream = useCallback(() => {
    stopTimer();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    recorderRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  }, [stopTimer]);

  const clearPreview = useCallback(() => {
    setCapturedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setCapturedFile(null);
    setSizeError(null);
    setElapsedSec(0);
    setIsRecording(false);
    setIsPaused(false);
  }, []);

  const openMediaStream = useCallback(
    async (targetMode: CameraCaptureMode, targetFacing: 'environment' | 'user', isCancelled: () => boolean) => {
      stopStream();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (!isCancelled()) {
          setStarting(false);
          setError('Camera API is unavailable in this browser context. Use the device fallback below.');
        }
        return;
      }

      if (targetMode === 'video' && typeof MediaRecorder === 'undefined') {
        if (!isCancelled()) {
          setStarting(false);
          setError('In-browser video recording (MediaRecorder) is not supported here. Use the device fallback below.');
        }
        return;
      }

      try {
        let stream: MediaStream;
        let audioUnavailable = false;
        if (targetMode === 'video') {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              video: { facingMode: { ideal: targetFacing } },
              audio: true,
            });
          } catch {
            // Fall back to video-only if microphone permission was denied or no mic exists
            stream = await navigator.mediaDevices.getUserMedia({
              video: { facingMode: { ideal: targetFacing } },
              audio: false,
            });
            audioUnavailable = true;
          }
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: targetFacing } },
            audio: false,
          });
        }

        if (isCancelled()) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setNotice(audioUnavailable ? 'Microphone unavailable — recording video without audio.' : null);
        setError(null);
        setStarting(false);
      } catch (err) {
        if (!isCancelled()) {
          setStarting(false);
          const msg = err instanceof Error ? err.message : 'Camera permission denied';
          setError(`Could not access camera (${msg}). You can still use the device fallback below.`);
        }
      }
    },
    [stopStream]
  );

  useEffect(() => {
    if (capturedUrl) return;
    let cancelled = false;
    void openMediaStream(mode, facingMode, () => cancelled);
    return () => {
      cancelled = true;
      stopStream();
    };
  }, [mode, facingMode, capturedUrl, openMediaStream, stopStream]);

  useEffect(() => {
    return () => {
      stopStream();
      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
    };
  }, [capturedUrl, stopStream]);

  const handleClose = () => {
    stopStream();
    clearPreview();
    onClose();
  };

  const handleModeSwitch = (nextMode: CameraCaptureMode) => {
    if (nextMode === mode || isRecording) return;
    clearPreview();
    setError(null);
    setNotice(null);
    setStarting(true);
    setMode(nextMode);
  };

  const handleSnapPhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        setCapturedKind('photo');
        setCapturedFile(file);
        setCapturedUrl(url);
        setSizeError(
          file.size > MAX_ATTACHMENT_BYTES
            ? `Photo (${formatFileSize(file.size)}) exceeds the 25 MiB limit.`
            : null
        );
        stopStream();
      },
      'image/jpeg',
      0.92
    );
  };

  const handleStartRecording = () => {
    const stream = streamRef.current;
    if (!stream || isRecording) return;

    const supportedMime = pickSupportedVideoMime();
    if (supportedMime === null) {
      setError('MediaRecorder is not supported in this browser.');
      return;
    }

    chunksRef.current = [];
    recordedBytesRef.current = 0;
    setSizeError(null);
    setError(null);

    try {
      const options: MediaRecorderOptions = supportedMime ? { mimeType: supportedMime } : {};
      const recorder = new MediaRecorder(stream, options);
      recorderRef.current = recorder;
      setCanPause(typeof recorder.pause === 'function' && typeof recorder.resume === 'function');

      recorder.ondataavailable = (evt: BlobEvent) => {
        if (evt.data && evt.data.size > 0) {
          chunksRef.current.push(evt.data);
          recordedBytesRef.current += evt.data.size;
          if (recordedBytesRef.current >= MAX_ATTACHMENT_BYTES && recorder.state !== 'inactive') {
            recorder.stop();
          }
        }
      };

      recorder.onerror = () => {
        stopTimer();
        setIsRecording(false);
        setIsPaused(false);
        setError('Video recording failed due to a browser media error.');
      };

      recorder.onstop = () => {
        stopTimer();
        setIsRecording(false);
        setIsPaused(false);
        const actualMime = (recorder.mimeType || supportedMime || 'video/webm').split(';')[0].trim();
        const ext = extensionForVideoMime(actualMime);
        const blob = new Blob(chunksRef.current, { type: actualMime });
        chunksRef.current = [];

        if (blob.size === 0) {
          setError('Recorded video was empty. Please try again.');
          return;
        }

        const file = new File([blob], `video-${Date.now()}${ext}`, { type: actualMime });
        const url = URL.createObjectURL(blob);
        setCapturedKind('video');
        setCapturedFile(file);
        setCapturedUrl(url);
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setSizeError(
            `Recorded video (${formatFileSize(file.size)}) exceeds the 25 MiB limit. Retake a shorter video or discard.`
          );
        }
        stopStream();
      };

      setElapsedSec(0);
      setIsRecording(true);
      setIsPaused(false);
      recorder.start(250);

      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 1);
      }, 1000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start video recorder';
      setError(`Could not start recording: ${msg}`);
    }
  };

  const handleTogglePause = () => {
    const recorder = recorderRef.current;
    if (!recorder || !isRecording) return;

    if (recorder.state === 'recording' && typeof recorder.pause === 'function') {
      recorder.pause();
      stopTimer();
      setIsPaused(true);
    } else if (recorder.state === 'paused' && typeof recorder.resume === 'function') {
      recorder.resume();
      setIsPaused(false);
      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 1);
      }, 1000);
    }
  };

  const handleStopRecording = () => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    recorder.stop();
  };

  const handleRetake = () => {
    clearPreview();
    setStarting(true);
  };

  const handleUseCapture = () => {
    if (!capturedFile || sizeError) return;
    stopStream();
    onCapture(capturedFile);
    onClose();
  };

  const handleFallbackSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      stopStream();
      onCapture(file);
      onClose();
    }
  };

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Camera capture">
      <div className="camera-modal">
        <div className="camera-modal__header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <IcCamera size={16} />
            <h3>{mode === 'photo' ? 'Take Photograph' : 'Record Video'}</h3>
          </div>
          <div className="camera-mode-tabs" role="tablist" aria-label="Capture mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'photo'}
              className={`camera-mode-tab${mode === 'photo' ? ' active' : ''}`}
              onClick={() => handleModeSwitch('photo')}
              disabled={isRecording}
            >
              Photo
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'video'}
              className={`camera-mode-tab${mode === 'video' ? ' active' : ''}`}
              onClick={() => handleModeSwitch('video')}
              disabled={isRecording}
            >
              Video
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={handleClose}
            aria-label="Close camera"
          >
            <IcClose size={15} />
          </button>
        </div>

        <div className="camera-modal__viewport">
          {capturedUrl ? (
            capturedKind === 'video' ? (
              <video
                src={capturedUrl}
                controls
                playsInline
                className="camera-modal__preview"
              />
            ) : (
              <img src={capturedUrl} alt="Captured preview" className="camera-modal__preview" />
            )
          ) : (
            <video
              ref={videoRef}
              className="camera-modal__video"
              autoPlay
              playsInline
              muted
            />
          )}

          {isRecording && (
            <div className="camera-rec-badge" aria-live="polite">
              <span className={`camera-rec-dot${isPaused ? ' paused' : ''}`} />
              <span>{isPaused ? 'PAUSED' : 'REC'}</span>
              <span>{formatDuration(elapsedSec)}</span>
            </div>
          )}

          {starting && !error && !capturedUrl && (
            <div className="camera-modal__status">Starting camera…</div>
          )}

          {error && !capturedUrl && (
            <div className="camera-modal__error">
              <p>{error}</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => fallbackInputRef.current?.click()}
              >
                {mode === 'video' ? 'Open Device Video Recorder / File' : 'Open Device Camera / Gallery'}
              </button>
            </div>
          )}
        </div>

        {(notice || sizeError) && (
          <div className={`camera-modal__banner${sizeError ? ' error' : ''}`} role="status">
            {sizeError || notice}
          </div>
        )}

        <input
          ref={fallbackInputRef}
          type="file"
          accept={mode === 'video' ? 'video/*' : 'image/*'}
          capture="environment"
          style={{ display: 'none' }}
          onChange={handleFallbackSelect}
        />

        <div className="camera-modal__actions">
          {capturedUrl ? (
            <>
              {capturedFile && (
                <span className="text-xs text-secondary" style={{ marginRight: 'auto' }}>
                  {capturedFile.name} · {formatFileSize(capturedFile.size)}
                </span>
              )}
              <button type="button" className="btn btn-ghost" onClick={handleClose}>
                Discard
              </button>
              <button type="button" className="btn btn-ghost" onClick={handleRetake}>
                Retake
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleUseCapture}
                disabled={!!sizeError}
              >
                {capturedKind === 'video' ? 'Attach Video' : 'Attach Photo'}
              </button>
            </>
          ) : mode === 'photo' ? (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))}
                disabled={starting || !!error}
              >
                Switch Camera
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleSnapPhoto}
                disabled={starting || !!error}
              >
                Capture Photo
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))}
                disabled={starting || !!error || isRecording}
              >
                Switch Camera
              </button>
              {isRecording && canPause && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={handleTogglePause}
                >
                  {isPaused ? 'Resume' : 'Pause'}
                </button>
              )}
              {!isRecording ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleStartRecording}
                  disabled={starting || !!error}
                >
                  Start Recording
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={handleStopRecording}
                >
                  Stop Recording
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
