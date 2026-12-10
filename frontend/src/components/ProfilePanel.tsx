/**
 * ProfilePanel.tsx — Contextual right-side contact / group profile panel.
 * Displays avatar, status, call/meeting actions, shared media, and conversation settings.
 */
import type { AttachmentMetadata, ChatContext, ChatMessage, ConversationPrefs } from '../types';
import {
  IcArchive,
  IcBellOff,
  IcClose,
  IcFile,
  IcHash,
  IcLogout,
  IcPhone,
  IcStar,
  IcVideo,
} from './icons';
import { formatFileSize } from '../utils/format';

interface ProfilePanelProps {
  context: ChatContext;
  onlineUsers: string[];
  roomMembers: Record<string, string[]>;
  messages: ChatMessage[];
  prefs: ConversationPrefs;
  onTogglePref: (key: keyof ConversationPrefs) => void;
  onStartVoiceCall?: (peer: string) => void;
  onStartVideoCall?: (peer: string) => void;
  onJoinMeeting?: (room: string) => void;
  onLeaveRoom?: (room: string) => void;
  onOpenMedia?: (attachment: AttachmentMetadata) => void;
  onClose: () => void;
  callBusy?: boolean;
}

const initials = (name: string) => name.slice(0, 2).toUpperCase();

export default function ProfilePanel({
  context,
  onlineUsers,
  roomMembers,
  messages,
  prefs,
  onTogglePref,
  onStartVoiceCall,
  onStartVideoCall,
  onJoinMeeting,
  onLeaveRoom,
  onOpenMedia,
  onClose,
  callBusy = false,
}: ProfilePanelProps) {
  const isDm = context.type === 'dm';
  const isRoom = context.type === 'room';
  const isGlobal = context.type === 'global';

  const title = isDm ? context.peer : isRoom ? `#${context.room}` : 'Global Chat';
  const isPeerOnline = isDm && onlineUsers.includes(context.peer);
  const members = isRoom ? roomMembers[context.room] ?? [] : [];

  const sharedMedia = messages
    .filter((m) => !!m.attachment)
    .map((m) => m.attachment!)
    .slice(-8)
    .reverse();

  return (
    <aside className="profile-panel" aria-label="Conversation details">
      <div className="profile-panel__header">
        <h4>{isDm ? 'Contact Info' : isRoom ? 'Group Info' : 'Channel Info'}</h4>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={onClose}
          aria-label="Close details panel"
        >
          <IcClose size={15} />
        </button>
      </div>

      <div className="profile-panel__body">
        {/* Identity Hero */}
        <div className="profile-panel__hero">
          <div className={`profile-panel__avatar${isRoom ? ' room' : isGlobal ? ' global' : ''}`}>
            {isDm ? initials(context.peer) : isRoom ? <IcHash size={24} /> : '🌐'}
          </div>
          <h3 className="profile-panel__name">{title}</h3>
          <div className="profile-panel__subtitle">
            {isDm && (
              <span className={`status-pill ${isPeerOnline ? 'online' : 'offline'}`}>
                {isPeerOnline ? 'Online' : 'Offline'}
              </span>
            )}
            {isRoom && <span>{members.length > 0 ? `${members.length} members` : 'Group conversation'}</span>}
            {isGlobal && <span>{onlineUsers.length} online</span>}
          </div>

          {/* Quick Actions */}
          {isDm && (
            <div className="profile-panel__actions">
              <button
                type="button"
                className="profile-action-btn"
                disabled={!isPeerOnline || callBusy}
                onClick={() => onStartVoiceCall?.(context.peer)}
              >
                <span className="profile-action-btn__icon">
                  <IcPhone size={16} />
                </span>
                <span>Audio Call</span>
              </button>
              <button
                type="button"
                className="profile-action-btn"
                disabled={!isPeerOnline || callBusy}
                onClick={() => onStartVideoCall?.(context.peer)}
              >
                <span className="profile-action-btn__icon">
                  <IcVideo size={16} />
                </span>
                <span>Video Call</span>
              </button>
            </div>
          )}

          {isRoom && (
            <div className="profile-panel__actions">
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                onClick={() => onJoinMeeting?.(context.room)}
              >
                <IcVideo size={15} />
                <span>Join Video Meeting</span>
              </button>
            </div>
          )}
        </div>

        {/* Group Participants */}
        {isRoom && members.length > 0 && (
          <div className="profile-panel__section">
            <div className="profile-panel__section-title">
              <h4>Participants ({members.length})</h4>
            </div>
            <div className="profile-participants">
              {members.map((member) => (
                <div key={member} className="profile-participant-row">
                  <span className="profile-participant-avatar">{initials(member)}</span>
                  <span className="profile-participant-name">{member}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Shared Media */}
        {sharedMedia.length > 0 && (
          <div className="profile-panel__section">
            <div className="profile-panel__section-title">
              <h4>Shared Media ({sharedMedia.length})</h4>
            </div>
            <div className="profile-media-list">
              {sharedMedia.map((att) => (
                <button
                  key={att.attachment_id}
                  type="button"
                  className="profile-media-item"
                  onClick={() => onOpenMedia?.(att)}
                  title={att.filename}
                >
                  <IcFile size={14} />
                  <span className="profile-media-item__name">{att.filename}</span>
                  <span className="profile-media-item__size">{formatFileSize(att.size_bytes)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Conversation Settings */}
        <div className="profile-panel__section">
          <div className="profile-panel__section-title">
            <h4>Settings</h4>
          </div>
          <div className="profile-settings-list">
            <button
              type="button"
              className="profile-setting-row"
              onClick={() => onTogglePref('muted')}
            >
              <span className="profile-setting-row__left">
                <IcBellOff size={15} />
                <span>Mute Notifications</span>
              </span>
              <span className={`toggle-pill${prefs.muted ? ' on' : ''}`} />
            </button>

            <button
              type="button"
              className="profile-setting-row"
              onClick={() => onTogglePref('starred')}
            >
              <span className="profile-setting-row__left">
                <IcStar size={15} filled={!!prefs.starred} />
                <span>{prefs.starred ? 'Starred Chat' : 'Star Chat'}</span>
              </span>
              <span className={`toggle-pill${prefs.starred ? ' on' : ''}`} />
            </button>

            <button
              type="button"
              className="profile-setting-row"
              onClick={() => onTogglePref('archived')}
            >
              <span className="profile-setting-row__left">
                <IcArchive size={15} />
                <span>{prefs.archived ? 'Unarchive Chat' : 'Archive Chat'}</span>
              </span>
              <span className={`toggle-pill${prefs.archived ? ' on' : ''}`} />
            </button>

            {isRoom && onLeaveRoom && (
              <button
                type="button"
                className="profile-setting-row danger"
                onClick={() => onLeaveRoom(context.room)}
              >
                <span className="profile-setting-row__left">
                  <IcLogout size={15} />
                  <span>Leave Group</span>
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
