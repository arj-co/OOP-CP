/**
 * NewChatModal.tsx — Start a new direct message or join/create a group room.
 */
import { useState } from 'react';
import { IcClose, IcHash, IcUser } from './icons';

interface NewChatModalProps {
  username: string;
  onlineUsers: string[];
  joinedRooms: string[];
  discoveredRooms: string[];
  onStartDm: (peer: string) => void;
  onJoinRoom: (room: string) => void;
  onCreateRoom: (room: string) => void;
  onClose: () => void;
}

export default function NewChatModal({
  username,
  onlineUsers,
  joinedRooms,
  discoveredRooms,
  onStartDm,
  onJoinRoom,
  onCreateRoom,
  onClose,
}: NewChatModalProps) {
  const [tab, setTab] = useState<'dm' | 'room'>('dm');
  const [roomInput, setRoomInput] = useState('');
  const [roomError, setRoomError] = useState('');

  const peers = onlineUsers.filter((u) => u !== username);
  const availableRooms = discoveredRooms.filter((r) => !joinedRooms.includes(r));

  const handleRoomSubmit = (create: boolean) => {
    const trimmed = roomInput.trim();
    if (!trimmed) {
      setRoomError('Enter a group name');
      return;
    }
    if (!/^[a-zA-Z0-9_#-]{1,32}$/.test(trimmed)) {
      setRoomError('Use 1–32 letters, digits, _, -, or #');
      return;
    }
    if (create) {
      onCreateRoom(trimmed);
    } else {
      onJoinRoom(trimmed);
    }
    onClose();
  };

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="New chat">
      <div className="new-chat-modal">
        <div className="new-chat-modal__header">
          <h3>New Chat</h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="Close"
          >
            <IcClose size={15} />
          </button>
        </div>

        <div className="new-chat-modal__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'dm'}
            className={`camera-mode-tab${tab === 'dm' ? ' active' : ''}`}
            onClick={() => setTab('dm')}
          >
            Direct Message
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'room'}
            className={`camera-mode-tab${tab === 'room' ? ' active' : ''}`}
            onClick={() => setTab('room')}
          >
            Join or Create Group
          </button>
        </div>

        {tab === 'dm' ? (
          <div className="new-chat-modal__list">
            {peers.length === 0 ? (
              <div className="text-sm text-secondary" style={{ padding: '20px 8px', textAlign: 'center' }}>
                No other users are currently online.
              </div>
            ) : (
              peers.map((peer) => (
                <button
                  key={peer}
                  type="button"
                  className="new-chat-modal__row"
                  onClick={() => {
                    onStartDm(peer);
                    onClose();
                  }}
                >
                  <span className="new-chat-modal__avatar">
                    <IcUser size={15} />
                  </span>
                  <span className="new-chat-modal__name">{peer}</span>
                  <span className="new-chat-modal__status">Online</span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div className="new-chat-modal__room-body">
            <div className="form-group">
              <label className="form-label" htmlFor="new-chat-room-input">Group name</label>
              <input
                id="new-chat-room-input"
                className="input-field"
                placeholder="e.g. design-team"
                value={roomInput}
                maxLength={32}
                onChange={(e) => {
                  setRoomInput(e.target.value);
                  setRoomError('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleRoomSubmit(false);
                }}
              />
              {roomError && <div className="text-xs" style={{ color: 'var(--error)' }}>{roomError}</div>}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1 }}
                onClick={() => handleRoomSubmit(false)}
              >
                Join Group
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ flex: 1 }}
                onClick={() => handleRoomSubmit(true)}
              >
                Create Group
              </button>
            </div>

            {availableRooms.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div className="form-label" style={{ marginBottom: 6 }}>Active groups</div>
                <div className="new-chat-modal__list" style={{ maxHeight: 160 }}>
                  {availableRooms.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className="new-chat-modal__row"
                      onClick={() => {
                        onJoinRoom(r);
                        onClose();
                      }}
                    >
                      <span className="new-chat-modal__avatar room">
                        <IcHash size={14} />
                      </span>
                      <span className="new-chat-modal__name">#{r}</span>
                      <span className="new-chat-modal__status">Join</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
