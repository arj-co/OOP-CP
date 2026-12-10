/** One-to-one voice/video call UI and WebRTC peer connection lifecycle. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActiveCallState, CallSignal } from '../types';
import { IcMaximize, IcMinimize, IcPhone } from './icons';

interface CallOverlayProps {
  call: ActiveCallState | null;
  signals: CallSignal[];
  error: string | null;
  getIceServers: () => Promise<RTCIceServer[]>;
  sendSignal: (callId: string, signal: Omit<CallSignal, 'id' | 'callId' | 'from'>) => boolean;
  accept: () => void;
  reject: () => void;
  cancel: () => void;
  end: (errorMessage?: string) => void;
  markActive: () => void;
  clearError: () => void;
}

export default function CallOverlay({
  call,
  signals,
  error,
  getIceServers,
  sendSignal,
  accept,
  reject,
  cancel,
  end,
  markActive,
  clearError,
}: CallOverlayProps) {
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [muted, setMuted] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState('Preparing call');
  const [minimized, setMinimized] = useState(false);

  const peerRef = useRef<RTCPeerConnection | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const incomingSignalsRef = useRef<CallSignal[]>(signals);
  const processedSignalsRef = useRef(new Set<string>());
  const processSignalsRef = useRef<(() => Promise<void>) | null>(null);

  incomingSignalsRef.current = signals;
  const callId = call?.id;
  const callMode = call?.mode;
  const callDirection = call?.direction;
  const shouldConnect = call?.status === 'connecting' || call?.status === 'active';

  const bindLocalVideo = useCallback((element: HTMLVideoElement | null) => {
    if (!element) return;
    element.srcObject = localStream;
    if (localStream) void element.play().catch(() => undefined);
  }, [localStream]);

  const bindRemoteVideo = useCallback((element: HTMLVideoElement | null) => {
    if (!element) return;
    element.srcObject = remoteStream;
    if (remoteStream) void element.play().catch(() => undefined);
  }, [remoteStream]);

  const bindRemoteAudio = useCallback((element: HTMLAudioElement | null) => {
    if (!element) return;
    element.srcObject = remoteStream;
    if (remoteStream) void element.play().catch(() => undefined);
  }, [remoteStream]);

  useEffect(() => {
    if (!callId || callId === 'pending' || !shouldConnect || !callMode || !callDirection) return;

    let cancelled = false;
    let peer: RTCPeerConnection | null = null;
    let stream: MediaStream | null = null;
    let draining = false;
    let mediaReady = false;
    let localTracksAttached = false;
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingCandidates: RTCIceCandidateInit[] = [];
    processedSignalsRef.current.clear();
    setMediaError(null);
    setMediaNotice(null);
    setConnectionState('Preparing call');
    setMuted(false);
    setCameraEnabled(callMode === 'video');
    remoteStreamRef.current = null;

    const addPendingCandidates = async () => {
      if (!peer?.remoteDescription) return;
      while (pendingCandidates.length > 0) {
        const candidate = pendingCandidates.shift();
        if (candidate) await peer.addIceCandidate(candidate);
      }
    };

    const attachLocalTracks = () => {
      if (!peer || !stream || localTracksAttached) return;
      for (const track of stream.getTracks()) peer.addTrack(track, stream);
      localTracksAttached = true;
    };

    const processIncomingSignals = async () => {
      if (cancelled || !peer || !mediaReady || draining) return;
      draining = true;
      try {
        while (true) {
          if (cancelled) break;
          const next = incomingSignalsRef.current.find(
            (signal) => signal.callId === callId && !processedSignalsRef.current.has(signal.id)
          );
          if (!next) break;
          processedSignalsRef.current.add(next.id);

          if (next.signalType === 'ice_candidate' && next.candidate) {
            if (!peer.remoteDescription) pendingCandidates.push(next.candidate);
            else await peer.addIceCandidate(next.candidate);
          } else if (next.signalType === 'offer' && next.description && callDirection === 'incoming') {
            await peer.setRemoteDescription(next.description);
            if (cancelled) return;
            // Match local tracks to the media sections from the caller's offer
            // before building the answer. Adding tracks before setRemoteDescription
            // can leave a callee camera on an unnegotiated video transceiver.
            attachLocalTracks();
            await addPendingCandidates();
            const answer = await peer.createAnswer();
            await peer.setLocalDescription(answer);
            if (cancelled) return;
            const description = peer.localDescription?.toJSON() ?? answer;
            if (!sendSignal(callId, { signalType: 'answer', description })) {
              throw new Error('Could not send the call answer.');
            }
          } else if (next.signalType === 'answer' && next.description && callDirection === 'outgoing') {
            await peer.setRemoteDescription(next.description);
            await addPendingCandidates();
          }
        }
      } finally {
        draining = false;
      }
    };
    processSignalsRef.current = processIncomingSignals;

    const startPeer = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('This browser cannot access the microphone or camera. Open the app over trusted HTTPS.');
      }
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('This browser does not support WebRTC calls.');
      }

      const iceServers = await getIceServers();
      if (cancelled) return;
      peer = new RTCPeerConnection({ iceServers });
      peerRef.current = peer;
      peer.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignal(callId, { signalType: 'ice_candidate', candidate: event.candidate.toJSON() });
        }
      };
      peer.ontrack = (event) => {
        const aggregate = remoteStreamRef.current ?? new MediaStream();
        const tracks = event.streams[0]?.getTracks() ?? [event.track];
        for (const track of tracks) {
          if (!aggregate.getTracks().some((currentTrack) => currentTrack.id === track.id)) {
            aggregate.addTrack(track);
          }
        }
        remoteStreamRef.current = aggregate;
        // Create a fresh MediaStream identity on every track event. Some
        // browsers reuse the same stream object as audio and video arrive,
        // which otherwise leaves React showing the initial audio-only view.
        setRemoteStream(new MediaStream(aggregate.getTracks()));
      };
      peer.onconnectionstatechange = () => {
        if (!peer) return;
        if (peer.connectionState === 'connected') {
          if (disconnectTimer) clearTimeout(disconnectTimer);
          disconnectTimer = null;
          setConnectionState('Connected');
          markActive();
        } else if (peer.connectionState === 'connecting') {
          setConnectionState('Connecting');
        } else if (peer.connectionState === 'disconnected') {
          setConnectionState('Reconnecting');
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              if (peer?.connectionState === 'disconnected') {
                end('The call lost its network connection.');
              }
            }, 10000);
          }
        } else if (peer.connectionState === 'failed') {
          if (disconnectTimer) clearTimeout(disconnectTimer);
          disconnectTimer = null;
          end('The call could not connect. Check the network and TURN configuration.');
        }
      };

      let videoUnavailable = false;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: callMode === 'video' });
      } catch (err) {
        if (callMode !== 'video') throw err;
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        videoUnavailable = true;
      }
      if (cancelled || !stream) {
        stream?.getTracks().forEach((track) => track.stop());
        return;
      }
      setLocalStream(stream);
      setCameraEnabled(stream.getVideoTracks().some((track) => track.enabled));
      if (videoUnavailable) setMediaNotice('Camera unavailable. Continuing with voice only.');
      mediaReady = true;

      if (callDirection === 'outgoing') {
        attachLocalTracks();
        // A video call still needs a video m-line if the caller has no camera,
        // so the callee can send video back if its camera is available.
        if (callMode === 'video' && stream.getVideoTracks().length === 0) {
          peer.addTransceiver('video', { direction: 'recvonly' });
        }
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        const description = peer.localDescription?.toJSON() ?? offer;
        if (!sendSignal(callId, { signalType: 'offer', description })) {
          throw new Error('Could not send the call offer.');
        }
      }
      await processIncomingSignals();
    };

    void startPeer().catch((err: unknown) => {
      if (cancelled) return;
      const message = err instanceof Error ? err.message : 'Could not access the call devices.';
      setMediaError(message);
      end(message);
    });

    return () => {
      cancelled = true;
      processSignalsRef.current = null;
      if (disconnectTimer) clearTimeout(disconnectTimer);
      peer?.close();
      if (peerRef.current === peer) peerRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      remoteStreamRef.current = null;
      setLocalStream((current) => (current === stream ? null : current));
      setRemoteStream(null);
    };
  }, [callId, callMode, callDirection, shouldConnect, getIceServers, sendSignal, markActive, end]);

  useEffect(() => {
    const activePeer = peerRef.current;
    if (activePeer && shouldConnect) {
      void processSignalsRef.current?.().catch((err: unknown) => {
        if (peerRef.current === activePeer) {
          end(err instanceof Error ? err.message : 'Call signaling failed.');
        }
      });
    }
  }, [signals, shouldConnect, end]);

  if (!call && !error && !mediaError) return null;

  const localVideoTrack = localStream?.getVideoTracks()[0];
  const isIncomingRinging = call?.direction === 'incoming' && call.status === 'ringing';
  const isOutgoingRinging = call?.direction === 'outgoing' && (call.status === 'starting' || call.status === 'ringing');
  const callStatusLabel = isIncomingRinging
    ? 'Incoming call'
    : isOutgoingRinging
      ? call?.status === 'starting' ? 'Starting call…' : 'Ringing…'
      : connectionState;
  const toggleMute = () => {
    const next = !muted;
    localStream?.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  };
  const toggleCamera = () => {
    if (!localVideoTrack) return;
    const next = !cameraEnabled;
    localVideoTrack.enabled = next;
    setCameraEnabled(next);
  };

  if (minimized && call) {
    return (
      <div className="floating-call-pill" role="region" aria-label={`Active call with ${call.peer}`}>
        <IcPhone size={15} />
        <div className="floating-call-pill__info">
          <strong>{call.peer}</strong>
          <span>{callStatusLabel}</span>
        </div>
        <audio className="call-audio-output" ref={bindRemoteAudio} autoPlay />
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={() => setMinimized(false)}
          title="Expand call"
          aria-label="Expand call"
        >
          <IcMaximize size={14} />
        </button>
        <button
          type="button"
          className="btn btn-danger"
          style={{ height: 28, padding: '0 10px', fontSize: 12 }}
          onClick={() => end()}
        >
          Hang up
        </button>
      </div>
    );
  }

  return (
    <div className="call-overlay" role="presentation">
      <section className="call-panel" role="dialog" aria-modal="true" aria-label="Voice and video call">
        {call ? (
          <>
            <header className="call-panel__header">
              <div>
                <div className="call-panel__eyebrow">{call.mode === 'video' ? 'Video call' : 'Voice call'}</div>
                <h2>{call.peer}</h2>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`call-status${call.status === 'active' ? ' is-active' : ''}`}>
                  {callStatusLabel}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  onClick={() => setMinimized(true)}
                  title="Minimize call"
                  aria-label="Minimize call"
                >
                  <IcMinimize size={14} />
                </button>
              </div>
            </header>

            {isIncomingRinging ? (
              <div className="call-panel__actions">
                <button type="button" className="btn btn-danger" onClick={reject} autoFocus>Decline</button>
                <button type="button" className="btn btn-primary" onClick={accept}>Accept</button>
              </div>
            ) : isOutgoingRinging ? (
              <div className="call-panel__actions">
                <button type="button" className="btn btn-danger" onClick={cancel} disabled={call.status === 'starting'}>
                  {call.status === 'starting' ? 'Starting call…' : 'Cancel call'}
                </button>
              </div>
            ) : (
              <>
                {call.mode === 'video' ? (
                  <div className="call-video-grid">
                    <div className="call-video call-video--remote">
                      {remoteStream?.getVideoTracks().length ? (
                        <video
                          ref={bindRemoteVideo}
                          autoPlay
                          playsInline
                          muted
                          onLoadedMetadata={(event) => { void event.currentTarget.play().catch(() => undefined); }}
                        />
                      ) : (
                        <div className="call-video__placeholder">
                          {remoteStream ? 'Voice only' : connectionState}
                        </div>
                      )}
                      <span>{call.peer}</span>
                      <audio className="call-audio-output" ref={bindRemoteAudio} autoPlay />
                    </div>
                    <div className="call-video call-video--local">
                      {localVideoTrack && cameraEnabled ? (
                        <video
                          ref={bindLocalVideo}
                          autoPlay
                          playsInline
                          muted
                          onLoadedMetadata={(event) => { void event.currentTarget.play().catch(() => undefined); }}
                        />
                      ) : (
                        <div className="call-video__placeholder">Camera off</div>
                      )}
                      <span>You</span>
                    </div>
                  </div>
                ) : (
                  <div className="call-audio-stage">
                    <div className="call-avatar">{call.peer.slice(0, 2).toUpperCase()}</div>
                    <span>{connectionState}</span>
                    <audio ref={bindRemoteAudio} autoPlay />
                  </div>
                )}
                {mediaNotice && <p className="call-panel__notice">{mediaNotice}</p>}
                <div className="call-panel__actions">
                  <button type="button" className={`btn ${muted ? 'btn-active' : 'btn-ghost'}`} onClick={toggleMute} disabled={!localStream}>
                    {muted ? 'Unmute' : 'Mute'}
                  </button>
                  {call.mode === 'video' && (
                    <button type="button" className={`btn ${cameraEnabled ? 'btn-ghost' : 'btn-active'}`} onClick={toggleCamera} disabled={!localVideoTrack}>
                      {cameraEnabled ? 'Camera off' : 'Camera on'}
                    </button>
                  )}
                  <button type="button" className="btn btn-danger" onClick={() => end()}>Hang up</button>
                </div>
              </>
            )}
          </>
        ) : (
          <div className="call-panel__error" role="alert">
            <h2>Call ended</h2>
            <p>{mediaError || error}</p>
            <button type="button" className="btn btn-primary" onClick={() => { setMediaError(null); clearError(); }}>Close</button>
          </div>
        )}
      </section>
    </div>
  );
}
