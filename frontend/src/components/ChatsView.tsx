/**
 * ChatsView.tsx — Main chat workspace.
 * Correctly routes messages to public / room / DM contexts.
 * Supports Message Flight Recorder inspection for any selected message.
 */
import { useState, useCallback } from 'react';
import type { AttachmentMetadata, ChatContext, ChatMessage } from '../types';
import ChatSidebar from './ChatSidebar';
import MessageFeed from './MessageFeed';
import ComposeBar from './ComposeBar';
import FlightRecorder from './FlightRecorder';
import { IcHash, IcUser, IcRefresh, IcFlightRecorder, IcPhone, IcVideo } from './icons';
import type { ChatSocketAPI } from '../hooks/useChatSocket';

interface ChatsViewProps {
  api: ChatSocketAPI;
  activeContext: ChatContext;
  onContextChange: (ctx: ChatContext) => void;
  onJoinRoomMeeting: (room: string) => void;
}

const contextTitle = (ctx: ChatContext): string => {
  switch (ctx.type) {
    case 'global': return 'Global';
    case 'room':   return `#${ctx.room}`;
    case 'dm':     return ctx.peer;
  }
};

/**
 * Filter messages for the active context.
 * System/error messages are always shown.
 */
function filterMessages(messages: ChatMessage[], ctx: ChatContext, _me: string): ChatMessage[] {
  return messages.filter(m => {
    if (m.kind === 'system' || m.kind === 'error') return true;

    switch (ctx.type) {
      case 'global':
        // Public broadcast (not in a room)
        return m.kind === 'public' && !m.room;
      case 'room':
        // Room messages for this specific room
        return m.kind === 'room' && m.room === ctx.room;
      case 'dm': {
        // Private messages between me and the peer
        if (m.kind !== 'private') return false;
        if (m.own) return m.target === ctx.peer;              // sent by me to peer
        return m.sender === ctx.peer;                         // received from peer
      }
    }
  });
}

export default function ChatsView({ api, activeContext, onContextChange, onJoinRoomMeeting }: ChatsViewProps) {
  const { username, onlineUsers, joinedRooms, messages } = api;
  const [selectedMessage, setSelectedMessage] = useState<ChatMessage | null>(null);

  const visibleMessages = filterMessages(messages, activeContext, username ?? '');

  const handleSend = useCallback((body: string, attachment?: AttachmentMetadata) => {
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
  }, [activeContext, api]);

  const handleJoinRoom = useCallback((room: string) => {
    api.joinRoom(room);
    onContextChange({ type: 'room', room });
  }, [api, onContextChange]);

  const contextSubtitle = (): string => {
    switch (activeContext.type) {
      case 'global': return `${onlineUsers.length} online`;
      case 'room':   return `Room`;
      case 'dm':     return 'Direct message';
    }
  };

  const callPeerOnline = activeContext.type === 'dm' && onlineUsers.some(
    (user) => user.toLowerCase() === activeContext.peer.toLowerCase()
  );
  const callControlsDisabled = !callPeerOnline || Boolean(api.call);

  return (
    <>
      <ChatSidebar
        username={username ?? ''}
        onlineUsers={onlineUsers}
        joinedRooms={joinedRooms}
        activeContext={activeContext}
        onContextChange={onContextChange}
        onJoinRoom={handleJoinRoom}
      />

      <div className="workspace">
        <div className="workspace__header">
          <div className="workspace__header-left">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {activeContext.type === 'room'   && <IcHash size={16} />}
              {activeContext.type === 'dm'     && <IcUser size={16} />}
              {activeContext.type === 'global' && <span>🌐</span>}
              <h2>{contextTitle(activeContext)}</h2>
            </div>
            <span className="text-xs text-secondary">{contextSubtitle()}</span>
          </div>
          <div className="workspace__header-right">
            {activeContext.type === 'dm' && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon call-start-button"
                  title={callPeerOnline ? `Start a voice call with ${activeContext.peer}` : `${activeContext.peer} is offline`}
                  aria-label={`Start a voice call with ${activeContext.peer}`}
                  disabled={callControlsDisabled}
                  onClick={() => api.startCall(activeContext.peer, 'audio')}
                >
                  <IcPhone size={16} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon call-start-button"
                  title={callPeerOnline ? `Start a video call with ${activeContext.peer}` : `${activeContext.peer} is offline`}
                  aria-label={`Start a video call with ${activeContext.peer}`}
                  disabled={callControlsDisabled}
                  onClick={() => api.startCall(activeContext.peer, 'video')}
                >
                  <IcVideo size={16} />
                </button>
              </>
            )}
            {activeContext.type === 'room' && (
              <button
                type="button"
                className="btn btn-secondary room-meeting-start"
                title={`Join the video meeting in #${activeContext.room}`}
                disabled={!joinedRooms.includes(activeContext.room) || Boolean(api.call)}
                onClick={() => onJoinRoomMeeting(activeContext.room)}
              >
                <IcVideo size={15} /> Join meeting
              </button>
            )}
            {visibleMessages.length > 0 && (
              <button
                className={`btn btn-ghost btn-icon ${selectedMessage ? 'btn-active' : ''}`}
                title="Inspect latest message in Flight Recorder"
                onClick={() => setSelectedMessage(selectedMessage ? null : visibleMessages[visibleMessages.length - 1])}
                aria-label="Toggle flight recorder"
              >
                <IcFlightRecorder size={15} />
              </button>
            )}
            <button
              id="refresh-users-btn"
              className="btn btn-ghost btn-icon"
              title="Refresh user list"
              onClick={() => api.requestUserList()}
              aria-label="Refresh user list"
            >
              <IcRefresh size={14} />
            </button>
          </div>
        </div>

        <div className="workspace-main-row" style={{ display: 'flex', flex: 1, minHeight: 0, position: 'relative' }}>
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, height: '100%' }}>
            <MessageFeed
              messages={visibleMessages}
              currentUser={username ?? ''}
              onSelectMessage={setSelectedMessage}
              fetchAttachmentUrl={api.fetchAttachmentUrl}
            />
            <ComposeBar
              context={activeContext}
              onSend={handleSend}
              onUploadAttachment={api.uploadAttachment}
            />
          </div>

          {selectedMessage && (
            <FlightRecorder
              message={selectedMessage}
              onClose={() => setSelectedMessage(null)}
            />
          )}
        </div>
      </div>
    </>
  );
}
