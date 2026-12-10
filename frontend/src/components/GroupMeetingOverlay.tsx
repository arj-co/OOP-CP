import { useEffect, useRef, useState } from 'react';
import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  type Participant,
} from 'livekit-client';
import type { RoomMeetingCredentials } from '../types';
import { MlsLiveKitKeyProvider } from '../crypto/livekit';
import { IcMaximize, IcMinimize, IcVideo } from './icons';

interface GroupMeetingOverlayProps {
  roomName: string;
  getCredentials: (room: string) => Promise<RoomMeetingCredentials>;
  getMediaKey: (room: string) => Promise<{ key: Uint8Array; epoch: number }>;
  onClose: () => void;
}

const MEETING_DATA_TOPIC = 'chatdesk-meeting-controls';
const REACTION_EMOJIS = ['👍', '❤️', '😂', '👏', '🎉'] as const;

interface FloatingReaction {
  id: string;
  emoji: string;
  sender: string;
}

function ParticipantTile({ participant, handRaised }: { participant: Participant; handRaised: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const screenShareRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoPublication = participant.getTrackPublication(Track.Source.Camera);
  const screenSharePublication = participant.getTrackPublication(Track.Source.ScreenShare);
  const audioPublication = participant.getTrackPublication(Track.Source.Microphone);
  const videoTrack = videoPublication?.track;
  const screenShareTrack = screenSharePublication?.track;
  const audioTrack = audioPublication?.track;
  const showVideo = Boolean(videoTrack && !videoPublication?.isMuted);
  const showScreenShare = Boolean(screenShareTrack && !screenSharePublication?.isMuted);
  const displayName = participant.name || participant.identity;

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !videoTrack || !showVideo) return;
    videoTrack.attach(element);
    void element.play().catch(() => undefined);
    return () => { videoTrack.detach(element); };
  }, [videoTrack, showVideo]);

  useEffect(() => {
    const element = screenShareRef.current;
    if (!element || !screenShareTrack || !showScreenShare) return;
    screenShareTrack.attach(element);
    void element.play().catch(() => undefined);
    return () => { screenShareTrack.detach(element); };
  }, [screenShareTrack, showScreenShare]);

  useEffect(() => {
    const element = audioRef.current;
    if (!element || !audioTrack || participant.isLocal) return;
    audioTrack.attach(element);
    void element.play().catch(() => undefined);
    return () => { audioTrack.detach(element); };
  }, [audioTrack, participant.isLocal]);

  return (
    <>
      <article className={`meeting-tile${participant.isLocal ? ' is-local' : ''}`}>
        {showVideo ? (
          <video ref={videoRef} autoPlay playsInline muted={participant.isLocal} />
        ) : (
          <div className="meeting-tile__avatar" aria-label={`${displayName} camera is off`}>
            {displayName.slice(0, 2).toUpperCase()}
          </div>
        )}
        {!participant.isLocal && <audio ref={audioRef} autoPlay playsInline />}
        <span className="meeting-tile__name">
          {displayName}{participant.isLocal ? ' (You)' : ''}
        </span>
        {handRaised && <span className="meeting-tile__hand" aria-label={`${displayName} raised their hand`}>✋</span>}
        <span className="meeting-tile__status">
          {audioPublication?.isMuted ? 'Muted' : ''}
          {!showVideo && audioPublication?.isMuted ? ' · Camera off' : !showVideo ? 'Camera off' : ''}
        </span>
      </article>
      {showScreenShare && (
        <article className="meeting-tile meeting-tile--screen">
          <video ref={screenShareRef} autoPlay playsInline muted />
          <span className="meeting-tile__name">{displayName} · Shared screen</span>
        </article>
      )}
    </>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not connect to the meeting.';
}

export default function GroupMeetingOverlay({ roomName, getCredentials, getMediaKey, onClose }: GroupMeetingOverlayProps) {
  const [connectionLabel, setConnectionLabel] = useState('Checking room access…');
  const [error, setError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [screenShareEnabled, setScreenShareEnabled] = useState(false);
  const [meetingReady, setMeetingReady] = useState(false);
  const [raisedHands, setRaisedHands] = useState<Set<string>>(() => new Set());
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [screenShareSupported] = useState(() => (
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  ));
  const [audioNeedsGesture, setAudioNeedsGesture] = useState(false);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const roomRef = useRef<Room | null>(null);
  const reactionTimersRef = useRef<Map<string, number>>(new Map());

  const showReaction = (emoji: string, sender: string) => {
    const id = crypto.randomUUID();
    setReactions((current) => [...current.slice(-7), { id, emoji, sender }]);
    const timer = window.setTimeout(() => {
      setReactions((current) => current.filter((reaction) => reaction.id !== id));
      reactionTimersRef.current.delete(id);
    }, 2600);
    reactionTimersRef.current.set(id, timer);
  };

  useEffect(() => {
    let cancelled = false;
    let activeRoom: Room | null = null;
    let keyRotationTimer = 0;

    const syncParticipants = (room: Room) => {
      setParticipants([room.localParticipant, ...room.remoteParticipants.values()]);
      setMicrophoneEnabled(room.localParticipant.isMicrophoneEnabled);
      setCameraEnabled(room.localParticipant.isCameraEnabled);
      setScreenShareEnabled(Boolean(room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track));
      setAudioNeedsGesture(!room.canPlaybackAudio);
    };

    const connect = async () => {
      try {
        const credentials = await getCredentials(roomName);
        if (cancelled) return;

        const keyProvider = new MlsLiveKitKeyProvider();
        await keyProvider.setMlsEpochKey(new Uint8Array(credentials.mediaKey), credentials.mediaKeyEpoch);
        const meeting = new Room({
          adaptiveStream: true,
          dynacast: true,
          encryption: {
            keyProvider,
            worker: new Worker(new URL('livekit-client/e2ee-worker', import.meta.url)),
          },
        });
        activeRoom = meeting;
        roomRef.current = meeting;

        const refresh = () => syncParticipants(meeting);
        meeting
          .on(RoomEvent.ParticipantConnected, refresh)
          .on(RoomEvent.ParticipantDisconnected, (participant) => {
            refresh();
            setRaisedHands((current) => {
              if (!current.has(participant.identity)) return current;
              const next = new Set(current);
              next.delete(participant.identity);
              return next;
            });
          })
          .on(RoomEvent.TrackSubscribed, refresh)
          .on(RoomEvent.TrackUnsubscribed, refresh)
          .on(RoomEvent.TrackPublished, refresh)
          .on(RoomEvent.TrackUnpublished, refresh)
          .on(RoomEvent.TrackMuted, refresh)
          .on(RoomEvent.TrackUnmuted, refresh)
          .on(RoomEvent.AudioPlaybackStatusChanged, refresh)
          .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
            if (topic !== MEETING_DATA_TOPIC || !participant) return;
            try {
              const value: unknown = JSON.parse(new TextDecoder().decode(payload));
              if (typeof value !== 'object' || value === null) return;
              const message = value as { type?: unknown; emoji?: unknown; raised?: unknown };
              if (message.type === 'reaction' && typeof message.emoji === 'string' && REACTION_EMOJIS.includes(message.emoji as typeof REACTION_EMOJIS[number])) {
                showReaction(message.emoji, participant.name || participant.identity);
              } else if (message.type === 'hand' && typeof message.raised === 'boolean') {
                setRaisedHands((current) => {
                  const next = new Set(current);
                  if (message.raised) next.add(participant.identity);
                  else next.delete(participant.identity);
                  return next;
                });
              }
            } catch {
              // Ignore malformed or unrelated room data messages.
            }
          })
          .on(RoomEvent.Reconnecting, () => {
            setConnectionLabel('Reconnecting…');
            setMeetingReady(false);
          })
          .on(RoomEvent.Reconnected, () => {
            setConnectionLabel('Connected');
            setMeetingReady(true);
          })
          .on(RoomEvent.ConnectionStateChanged, (state) => {
            if (state === ConnectionState.Reconnecting) {
              setConnectionLabel('Reconnecting…');
              setMeetingReady(false);
            } else if (state === ConnectionState.Connected) {
              setConnectionLabel('Connected');
              setMeetingReady(true);
            } else if (state === ConnectionState.Disconnected) {
              setConnectionLabel('Disconnected');
              setMeetingReady(false);
            }
          })
          .on(RoomEvent.Disconnected, () => {
            setConnectionLabel('Disconnected');
            setMeetingReady(false);
          });

        setConnectionLabel('Connecting to meeting…');
        await meeting.setE2EEEnabled(true);
        await meeting.connect(credentials.serverUrl, credentials.token, { autoSubscribe: true });
        if (cancelled) return;
        syncParticipants(meeting);
        setConnectionLabel('Connected');
        setMeetingReady(true);

        keyRotationTimer = window.setInterval(() => {
          void getMediaKey(roomName).then(async media => {
            if (cancelled || media.epoch <= keyProvider.getLatestManuallySetKeyIndex()) return;
            await keyProvider.setMlsEpochKey(media.key, media.epoch);
          }).catch(error => {
            if (cancelled) return;
            const message = errorMessage(error);
            if (message.includes('not established')) {
              setError('Room membership changed or ended. The encrypted meeting has been disconnected.');
              void meeting.disconnect();
              setConnectionLabel('Disconnected');
              setMeetingReady(false);
            } else {
              setMediaNotice(`Could not refresh the room encryption key: ${message}`);
            }
          });
        }, 1000);

        try {
          await meeting.localParticipant.enableCameraAndMicrophone();
          if (!cancelled) {
            syncParticipants(meeting);
            setMediaNotice(null);
          }
        } catch (mediaError) {
          if (!cancelled) {
            syncParticipants(meeting);
            setMediaNotice(`You joined, but the camera or microphone could not start: ${errorMessage(mediaError)}`);
          }
        }
      } catch (connectError) {
        if (!cancelled) {
          setConnectionLabel('Not connected');
          setError(errorMessage(connectError));
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (keyRotationTimer) window.clearInterval(keyRotationTimer);
      if (activeRoom) {
        activeRoom.removeAllListeners();
        void activeRoom.disconnect();
      }
      for (const timer of reactionTimersRef.current.values()) window.clearTimeout(timer);
      reactionTimersRef.current.clear();
      if (roomRef.current === activeRoom) roomRef.current = null;
    };
  }, [roomName, getCredentials, getMediaKey]);

  const toggleMicrophone = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setMicrophoneEnabled(!microphoneEnabled);
      setMicrophoneEnabled(room.localParticipant.isMicrophoneEnabled);
      setMediaNotice(null);
    } catch (toggleError) {
      setMediaNotice(`Microphone update failed: ${errorMessage(toggleError)}`);
    }
  };

  const toggleCamera = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setCameraEnabled(!cameraEnabled);
      setCameraEnabled(room.localParticipant.isCameraEnabled);
      setMediaNotice(null);
    } catch (toggleError) {
      setMediaNotice(`Camera update failed: ${errorMessage(toggleError)}`);
    }
  };

  const toggleScreenShare = async () => {
    const room = roomRef.current;
    if (!room || !screenShareSupported) return;
    try {
      await room.localParticipant.setScreenShareEnabled(!screenShareEnabled);
      setScreenShareEnabled(Boolean(room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track));
      setMediaNotice(null);
    } catch (shareError) {
      setMediaNotice(`Screen sharing could not start: ${errorMessage(shareError)}`);
    }
  };

  const sendReaction = async (emoji: typeof REACTION_EMOJIS[number]) => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({ type: 'reaction', emoji })),
        { reliable: false, topic: MEETING_DATA_TOPIC },
      );
      showReaction(emoji, 'You');
    } catch (reactionError) {
      setMediaNotice(`Reaction could not be sent: ${errorMessage(reactionError)}`);
    }
  };

  const toggleRaisedHand = async () => {
    const room = roomRef.current;
    if (!room) return;
    const identity = room.localParticipant.identity;
    const raised = !raisedHands.has(identity);
    setRaisedHands((current) => {
      const next = new Set(current);
      if (raised) next.add(identity);
      else next.delete(identity);
      return next;
    });
    try {
      await room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({ type: 'hand', raised })),
        { reliable: true, topic: MEETING_DATA_TOPIC },
      );
    } catch (handError) {
      setRaisedHands((current) => {
        const next = new Set(current);
        if (raised) next.delete(identity);
        else next.add(identity);
        return next;
      });
      setMediaNotice(`Hand status could not be shared: ${errorMessage(handError)}`);
    }
  };

  const startAudio = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.startAudio();
      setAudioNeedsGesture(false);
    } catch {
      setMediaNotice('Tap “Enable audio” again to allow meeting sound to play.');
    }
  };

  const [minimized, setMinimized] = useState(false);

  if (minimized) {
    return (
      <div className="floating-call-pill" role="region" aria-label={`Meeting in #${roomName}`}>
        <IcVideo size={15} />
        <div className="floating-call-pill__info">
          <strong>#{roomName}</strong>
          <span>{participants.length} in meeting</span>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={() => setMinimized(false)}
          title="Expand meeting"
          aria-label="Expand meeting"
        >
          <IcMaximize size={14} />
        </button>
        <button
          type="button"
          className="btn btn-danger"
          style={{ height: 28, padding: '0 10px', fontSize: 12 }}
          onClick={onClose}
        >
          Leave
        </button>
      </div>
    );
  }

  return (
    <div className="call-overlay meeting-overlay" role="presentation">
      <section className="meeting-panel" role="dialog" aria-modal="true" aria-label={`Video meeting in ${roomName}`}>
        <header className="meeting-panel__header">
          <div>
            <div className="call-panel__eyebrow">Room video meeting</div>
            <h2>#{roomName}</h2>
          </div>
          <div className="meeting-panel__header-right">
            {participants.length > 0 && <span className="meeting-count">{participants.length} here</span>}
            {raisedHands.size > 0 && <span className="meeting-count">✋ {raisedHands.size} hand{raisedHands.size === 1 ? '' : 's'} raised</span>}
            <span className={`call-status${connectionLabel === 'Connected' ? ' is-active' : ''}`}>
              {connectionLabel}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setMinimized(true)}
              title="Minimize meeting"
              aria-label="Minimize meeting"
            >
              <IcMinimize size={14} />
            </button>
            <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Close meeting">
              Close
            </button>
          </div>
        </header>

        {error ? (
          <div className="call-panel__error" role="alert">
            <h3>Could not join the meeting</h3>
            <p>{error}</p>
          </div>
        ) : (
          <>
            <div className="meeting-participant-grid">
              {participants.map((participant) => (
                <ParticipantTile
                  key={participant.identity}
                  participant={participant}
                  handRaised={raisedHands.has(participant.identity)}
                />
              ))}
              {participants.length === 0 && (
                <div className="meeting-loading">{connectionLabel}</div>
              )}
            </div>
            {reactions.length > 0 && (
              <div className="meeting-reaction-layer" aria-live="polite" aria-label="Meeting reactions">
                {reactions.map((reaction) => (
                  <div className="meeting-reaction-float" key={reaction.id}>
                    <span>{reaction.emoji}</span>
                    <small>{reaction.sender}</small>
                  </div>
                ))}
              </div>
            )}
            {mediaNotice && <p className="call-panel__notice">{mediaNotice}</p>}
          </>
        )}

        <footer className="meeting-controls">
          {audioNeedsGesture && !error && (
            <button type="button" className="btn btn-secondary" onClick={() => void startAudio()}>
              Enable audio
            </button>
          )}
          <button
            type="button"
            className={`btn ${microphoneEnabled ? 'btn-ghost' : 'btn-active'}`}
            onClick={() => void toggleMicrophone()}
            disabled={!meetingReady || Boolean(error)}
          >
            {microphoneEnabled ? 'Mute microphone' : 'Unmute microphone'}
          </button>
          <button
            type="button"
            className={`btn ${cameraEnabled ? 'btn-ghost' : 'btn-active'}`}
            onClick={() => void toggleCamera()}
            disabled={!meetingReady || Boolean(error)}
          >
            {cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
          </button>
          <button
            type="button"
            className={`btn ${screenShareEnabled ? 'btn-active' : 'btn-ghost'}`}
            onClick={() => void toggleScreenShare()}
            disabled={!meetingReady || Boolean(error) || !screenShareSupported}
            title={screenShareSupported ? 'Share your screen' : 'Screen sharing is unavailable in this browser'}
          >
            {screenShareEnabled ? 'Stop sharing' : 'Share screen'}
          </button>
          <button
            type="button"
            className={`btn ${raisedHands.has(roomRef.current?.localParticipant.identity ?? '') ? 'btn-active' : 'btn-ghost'}`}
            onClick={() => void toggleRaisedHand()}
            disabled={!meetingReady || Boolean(error)}
          >
            {raisedHands.has(roomRef.current?.localParticipant.identity ?? '') ? 'Lower hand' : 'Raise hand'}
          </button>
          <div className="meeting-reaction-picker" role="group" aria-label="Send emoji reaction">
            {REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="btn btn-ghost meeting-reaction-picker__button"
                onClick={() => void sendReaction(emoji)}
                disabled={!meetingReady || Boolean(error)}
                aria-label={`Send ${emoji} reaction`}
                title={`Send ${emoji}`}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-danger" onClick={onClose}>Leave meeting</button>
        </footer>
      </section>
    </div>
  );
}
