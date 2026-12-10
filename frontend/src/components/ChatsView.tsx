/**
 * ChatsView.tsx — Main 3-pane consumer chat workspace:
 * Conversation List | Active Chat (Header + MessageFeed + ComposeBar) | Contextual ProfilePanel
 */
import { useState, useCallback } from 'react';
import type { AttachmentMetadata, ChatContext, ChatMessage, ConversationPrefs } from '../types';
import ChatSidebar, { contextKey } from './ChatSidebar';
import MessageFeed from './MessageFeed';
import ComposeBar from './ComposeBar';
import ProfilePanel from './ProfilePanel';
import MediaLightbox from './MediaLightbox';
import {
  IcChevronLeft,
  IcHash,
  IcInfo,
  IcMenu,
  IcPhone,
  IcUser,
  IcVideo,
} from './icons';
import type { ChatSocketAPI } from '../hooks/useChatSocket';

interface ChatsViewProps {
  api: ChatSocketAPI;
  activeContext: ChatContext;
  onContextChange: (ctx: ChatContext) => void;
  filterMode: 'all' | 'starred' | 'archived';
  prefs: Record<string, ConversationPrefs>;
  onTogglePref: (ctx: ChatContext, key: keyof ConversationPrefs) => void;
  onOpenArchived: () => void;
  onBackToChats: () => void;
  onOpenMeeting?: (room: string) => void;
  onOpenMobileNav?: () => void;
  mobileShowChat: boolean;
  onMobileBackToList: () => void;
}

const contextTitle = (ctx: ChatContext): string => {
  switch (ctx.type) {
    case 'global':
      return 'Global';
    case 'room':
      return `#${ctx.room}`;
    case 'dm':
      return ctx.peer;
  }
};

function filterMessages(messages: ChatMessage[], ctx: ChatContext): ChatMessage[] {
  return messages.filter((m) => {
    if (m.kind === 'system' || m.kind === 'error') return true;
    switch (ctx.type) {
      case 'global':
        return m.kind === 'public' && !m.room;
      case 'room':
        return m.kind === 'room' && m.room === ctx.room;
      case 'dm': {
        if (m.kind !== 'private') return false;
        if (m.own) return m.target === ctx.peer;
        return m.sender === ctx.peer;
      }
    }
  });
}

export default function ChatsView({
  api,
  activeContext,
  onContextChange,
  filterMode,
  prefs,
  onTogglePref,
  onOpenArchived,
  onBackToChats,
  onOpenMeeting,
  onOpenMobileNav,
  mobileShowChat,
  onMobileBackToList,
}: ChatsViewProps) {
  const { username, onlineUsers, joinedRooms, roomMembers, messages } = api;
  const [profileOpen, setProfileOpen] = useState(true);
  const [lightbox, setLightbox] = useState<{ attachment: AttachmentMetadata; url: string } | null>(null);

  const visibleMessages = filterMessages(messages, activeContext);
  const activeKey = contextKey(activeContext);
  const activePrefs = prefs[activeKey] ?? {};

  const handleSend = useCallback(
    (body: string, attachment?: AttachmentMetadata) => {
      switch (activeContext.type) {
        case 'global':
          api.sendPublic(body, attachment);
          break;
        case 'room':
          api.sendRoomMessage(activeContext.room, body, attachment);
          break;
        case 'dm':
          api.sendPrivate(activeContext.peer, body, attachment);
          break;
      }
    },
    [activeContext, api]
  );

  const handleJoinRoom = useCallback(
    (room: string) => {
      api.joinRoom(room);
      onContextChange({ type: 'room', room });
    },
    [api, onContextChange]
  );

  const isDmPeerOnline = activeContext.type === 'dm' && onlineUsers.includes(activeContext.peer);
  const callBusy = api.call !== null;

  const contextSubtitle = (): string => {
    switch (activeContext.type) {
      case 'global':
        return `${onlineUsers.length} online`;
      case 'room': {
        const count = (roomMembers[activeContext.room] ?? []).length;
        return count > 0 ? `${count} members` : 'Group chat';
      }
      case 'dm':
        return isDmPeerOnline ? 'Online' : 'Offline';
    }
  };

  const handleOpenMediaFromPanel = async (att: AttachmentMetadata) => {
    try {
      const url = await api.fetchAttachmentUrl(att.attachment_id, att.category !== 'images' && att.category !== 'videos');
      if (att.category === 'images' || att.category === 'videos') {
        setLightbox({ attachment: att, url });
      } else {
        const a = document.createElement('a');
        a.href = url;
        a.download = att.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      // Errors are surfaced in attachment cards
    }
  };

  const handleDownloadLightbox = async () => {
    if (!lightbox) return;
    const url = await api.fetchAttachmentUrl(lightbox.attachment.attachment_id, true);
    const a = document.createElement('a');
    a.href = url;
    a.download = lightbox.attachment.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className={`chats-layout${mobileShowChat ? ' mobile-chat-active' : ''}`}>
      <ChatSidebar
        username={username ?? ''}
        onlineUsers={onlineUsers}
        joinedRooms={joinedRooms}
        messages={messages}
        activeContext={activeContext}
        filterMode={filterMode}
        prefs={prefs}
        onContextChange={onContextChange}
        onJoinRoom={handleJoinRoom}
        onOpenArchived={onOpenArchived}
        onBackToChats={onBackToChats}
      />

      <div className="workspace">
        <div className="workspace__header">
          <div className="workspace__header-left">
            {onOpenMobileNav && (
              <button
                type="button"
                className="btn btn-ghost btn-icon mobile-only"
                onClick={onOpenMobileNav}
                aria-label="Open navigation"
              >
                <IcMenu size={18} />
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-icon mobile-chat-back"
              onClick={onMobileBackToList}
              aria-label="Back to conversations"
            >
              <IcChevronLeft size={18} />
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div className={`header-avatar${activeContext.type === 'room' ? ' room' : ''}`}>
                {activeContext.type === 'room' && <IcHash size={15} />}
                {activeContext.type === 'dm' && <IcUser size={15} />}
                {activeContext.type === 'global' && <span>🌐</span>}
              </div>
              <div>
                <h2>{contextTitle(activeContext)}</h2>
                <span className="text-xs text-secondary">{contextSubtitle()}</span>
              </div>
            </div>
          </div>

          <div className="workspace__header-right">
            {activeContext.type === 'dm' && (
              <>
                <button
                  id="voice-call-btn"
                  type="button"
                  className="btn btn-ghost btn-icon"
                  title={
                    callBusy
                      ? 'Finish your current call first'
                      : isDmPeerOnline
                      ? `Voice call ${activeContext.peer}`
                      : `${activeContext.peer} is offline`
                  }
                  disabled={!isDmPeerOnline || callBusy}
                  onClick={() => api.startCall(activeContext.peer, 'audio')}
                  aria-label="Voice call"
                >
                  <IcPhone size={16} />
                </button>
                <button
                  id="video-call-btn"
                  type="button"
                  className="btn btn-ghost btn-icon"
                  title={
                    callBusy
                      ? 'Finish your current call first'
                      : isDmPeerOnline
                      ? `Video call ${activeContext.peer}`
                      : `${activeContext.peer} is offline`
                  }
                  disabled={!isDmPeerOnline || callBusy}
                  onClick={() => api.startCall(activeContext.peer, 'video')}
                  aria-label="Video call"
                >
                  <IcVideo size={16} />
                </button>
              </>
            )}

            {activeContext.type === 'room' && onOpenMeeting && (
              <button
                id="room-meeting-btn"
                type="button"
                className="btn btn-primary"
                style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                title={`Join video meeting in #${activeContext.room}`}
                onClick={() => onOpenMeeting(activeContext.room)}
              >
                <IcVideo size={14} />
                <span className="hide-xs">Join Meeting</span>
              </button>
            )}

            <button
              id="toggle-profile-btn"
              type="button"
              className={`btn btn-ghost btn-icon${profileOpen ? ' btn-active' : ''}`}
              title="Toggle conversation info"
              aria-label="Toggle conversation info"
              onClick={() => setProfileOpen((v) => !v)}
            >
              <IcInfo size={16} />
            </button>
          </div>
        </div>

        <div className="workspace-main-row">
          <div className="workspace-chat-col">
            <MessageFeed
              messages={visibleMessages}
              currentUser={username ?? ''}
              fetchAttachmentUrl={api.fetchAttachmentUrl}
              onOpenLightbox={(attachment, url) => setLightbox({ attachment, url })}
            />
            <ComposeBar
              context={activeContext}
              onSend={handleSend}
              onUploadAttachment={api.uploadAttachment}
            />
          </div>

          {profileOpen && (
            <ProfilePanel
              context={activeContext}
              onlineUsers={onlineUsers}
              roomMembers={roomMembers}
              messages={visibleMessages}
              prefs={activePrefs}
              onTogglePref={(key) => onTogglePref(activeContext, key)}
              onStartVoiceCall={(peer) => api.startCall(peer, 'audio')}
              onStartVideoCall={(peer) => api.startCall(peer, 'video')}
              onJoinMeeting={onOpenMeeting}
              onLeaveRoom={(room) => {
                api.leaveRoom(room);
                onContextChange({ type: 'global' });
              }}
              onOpenMedia={(att) => void handleOpenMediaFromPanel(att)}
              onClose={() => setProfileOpen(false)}
              callBusy={callBusy}
            />
          )}
        </div>
      </div>

      {lightbox && (
        <MediaLightbox
          attachment={lightbox.attachment}
          url={lightbox.url}
          onDownload={() => void handleDownloadLightbox()}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
