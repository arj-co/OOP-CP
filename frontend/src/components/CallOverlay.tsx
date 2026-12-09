/** One-to-one voice/video call UI and WebRTC peer connection lifecycle. */
import { useEffect, useRef, useState } from 'react';
import type { ActiveCallState, CallSignal } from '../types';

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

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const incomingSignalsRef = useRef<CallSignal[]>(signals);
  const processedSignalsRef = useRef(new Set<string>());
  const processSignalsRef = useRef<(() => Promise<void>) | null>(null);

  incomingSignalsRef.current = signals;
  const callId = call?.id;
  const callMode = call?.mode;
  const callDirection = call?.direction;
  const shouldConnect = call?.status === 'connecting' || call?.status === 'active';

  useEffect(() => {
    if (!localVideoRef.current) return;
    localVideoRef.current.srcObject = localStream;
    if (localStream) void localVideoRef.current.play().catch(() => undefined);
  }, [localStream, cameraEnabled]);

  useEffect(() => {
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = remoteStream;
    if (remoteVideoRef.current && remoteStream) void remoteVideoRef.current.play().catch(() => undefined);
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream;
      if (remoteStream) void remoteAudioRef.current.play().catch(() => undefined);
    }
  }, [remoteStream]);

  useEffect(() => {
    if (!callId || callId === 'pending' || !shouldConnect || !callMode || !callDirection) return;

    let cancelled = false;
    let peer: RTCPeerConnection | null = null;
    let stream: MediaStream | null = null;
    let draining = false;
    let mediaReady = false;
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingCandidates: RTCIceCandidateInit[] = [];
    processedSignalsRef.current.clear();
    setMediaError(null);
    setMediaNotice(null);
    setConnectionState('Preparing call');
    setMuted(false);
    setCameraEnabled(callMode === 'video');

    const addPendingCandidates = async () => {
      if (!peer?.remoteDescription) return;
      while (pendingCandidates.length > 0) {
        const candidate = pendingCandidates.shift();
        if (candidate) await peer.addIceCandidate(candidate);
      }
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
        if (event.streams[0]) {
          setRemoteStream(event.streams[0]);
        } else {
          const received = new MediaStream([event.track]);
          setRemoteStream(received);
        }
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

      // Keep a video media section in the offer even if this device later has
      // to fall back to microphone-only capture. The other peer can still send
      // video, and both peers retain working audio.
      if (callMode === 'video') peer.addTransceiver('video', { direction: 'sendrecv' });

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
      for (const track of stream.getTracks()) peer.addTrack(track, stream);
      mediaReady = true;

      if (callDirection === 'outgoing') {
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
              <span className={`call-status${call.status === 'active' ? ' is-active' : ''}`}>
                {callStatusLabel}
              </span>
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
                        <video ref={remoteVideoRef} autoPlay playsInline muted />
                      ) : (
                        <div className="call-video__placeholder">
                          {remoteStream ? 'Voice only' : connectionState}
                        </div>
                      )}
                      <span>{call.peer}</span>
                      <audio className="call-audio-output" ref={remoteAudioRef} autoPlay />
                    </div>
                    <div className="call-video call-video--local">
                      {localVideoTrack && cameraEnabled ? (
                        <video ref={localVideoRef} autoPlay playsInline muted />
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
                    <audio ref={remoteAudioRef} autoPlay />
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
