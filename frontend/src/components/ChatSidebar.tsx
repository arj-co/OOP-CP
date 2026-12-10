/**
 * ChatSidebar.tsx — Second-column conversation list.
 * Displays active, starred, or archived conversations with last message previews.
 * (No plaintext search bar — aligned with E2EE direction.)
 */
import { useState } from 'react';
import type { ChatContext, ChatMessage, ConversationPrefs } from '../types';
import { IcArchive, IcHash, IcPlus, IcStar } from './icons';

export function contextKey(ctx: ChatContext): string {
  switch (ctx.type) {
    case 'global':
      return 'global';
    case 'room':
      return `room:${ctx.room}`;
    case 'dm':
      return `dm:${ctx.peer}`;
  }
}

interface ChatSidebarProps {
  username: string;
  onlineUsers: string[];
  joinedRooms: string[];
  messages: ChatMessage[];
  activeContext: ChatContext;
  filterMode: 'all' | 'starred' | 'archived';
  prefs: Record<string, ConversationPrefs>;
  onContextChange: (ctx: ChatContext) => void;
  onJoinRoom: (room: string) => void;
  onOpenArchived: () => void;
  onBackToChats: () => void;
}

const initials = (name: string) => name.slice(0, 2).toUpperCase();

function formatShortTime(d?: Date): string {
  if (!d) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getLastMessage(messages: ChatMessage[], ctx: ChatContext): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === 'system' || m.kind === 'error') continue;
    if (ctx.type === 'global' && m.kind === 'public' && !m.room) return m;
    if (ctx.type === 'room' && m.kind === 'room' && m.room === ctx.room) return m;
    if (ctx.type === 'dm' && m.kind === 'private') {
      if ((m.own && m.target === ctx.peer) || (!m.own && m.sender === ctx.peer)) return m;
    }
  }
  return undefined;
}

function previewText(m?: ChatMessage, fallback = ''): string {
  if (!m) return fallback;
  if (m.attachment && !m.body) return `📎 ${m.attachment.filename}`;
  if (m.attachment && m.body) return `📎 ${m.body}`;
  return m.body;
}

export default function ChatSidebar({
  username,
  onlineUsers,
  joinedRooms,
  messages,
  activeContext,
  filterMode,
  prefs,
  onContextChange,
  onJoinRoom,
  onOpenArchived,
  onBackToChats,
}: ChatSidebarProps) {
  const [showJoinInput, setShowJoinInput] = useState(false);
  const [newRoom, setNewRoom] = useState('');

  const peers = onlineUsers.filter((u) => u !== username);

  const shouldInclude = (ctx: ChatContext): boolean => {
    const p = prefs[contextKey(ctx)] ?? {};
    if (filterMode === 'starred') return !!p.starred && !p.archived;
    if (filterMode === 'archived') return !!p.archived;
    return !p.archived;
  };

  const showGlobal = shouldInclude({ type: 'global' });
  const visibleRooms = joinedRooms.filter((r) => shouldInclude({ type: 'room', room: r }));
  const visiblePeers = peers.filter((u) => shouldInclude({ type: 'dm', peer: u }));

  const isCtxGlobal = activeContext.type === 'global';
  const isCtxRoom = (r: string) => activeContext.type === 'room' && activeContext.room === r;
  const isCtxDm = (u: string) => activeContext.type === 'dm' && activeContext.peer === u;

  const handleJoinSubmit = () => {
    const r = newRoom.trim();
    if (r) {
      onJoinRoom(r);
      setNewRoom('');
      setShowJoinInput(false);
    }
  };

  const title =
    filterMode === 'starred'
      ? 'Starred Chats'
      : filterMode === 'archived'
      ? 'Archived Chats'
      : 'Recent Chats';

  const hasAny = showGlobal || visibleRooms.length > 0 || visiblePeers.length > 0;

  return (
    <aside className="sidebar" aria-label="Conversations">
      <div className="sidebar__header">
        <h2>{title}</h2>
      </div>

      <div className="sidebar__list">
        {!hasAny && (
          <div className="empty-state" style={{ padding: '36px 16px' }}>
            <div className="empty-state__title" style={{ fontSize: 14 }}>
              {filterMode === 'starred'
                ? 'No starred chats'
                : filterMode === 'archived'
                ? 'No archived chats'
                : 'No active chats'}
            </div>
            <div className="empty-state__desc">
              {filterMode === 'all'
                ? 'Start a new chat or join a group.'
                : 'Use the conversation profile panel to star or archive chats.'}
            </div>
          </div>
        )}

        {/* Global */}
        {showGlobal && (() => {
          const ctx: ChatContext = { type: 'global' };
          const last = getLastMessage(messages, ctx);
          const p = prefs[contextKey(ctx)];
          return (
            <div
              id="ctx-global"
              className={`sidebar__item${isCtxGlobal ? ' active' : ''}`}
              onClick={() => onContextChange(ctx)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && onContextChange(ctx)}
            >
              <div className="sidebar__item-avatar global">🌐</div>
              <div className="sidebar__item-info">
                <div className="sidebar__item-top">
                  <span className="sidebar__item-name">Global</span>
                  {last && <span className="sidebar__item-time">{formatShortTime(last.timestamp)}</span>}
                </div>
                <div className="sidebar__item-meta">
                  {previewText(last, `${onlineUsers.length} online`)}
                </div>
              </div>
              {p?.starred && <IcStar size={12} filled className="sidebar__star-icon" />}
            </div>
          );
        })()}

        {/* Groups / Rooms */}
        {(visibleRooms.length > 0 || filterMode === 'all') && (
          <div className="sidebar__section-label">
            <h4>Groups</h4>
          </div>
        )}

        {visibleRooms.map((room) => {
          const ctx: ChatContext = { type: 'room', room };
          const last = getLastMessage(messages, ctx);
          const p = prefs[contextKey(ctx)];
          return (
            <div
              key={room}
              id={`ctx-room-${room}`}
              className={`sidebar__item${isCtxRoom(room) ? ' active' : ''}`}
              onClick={() => onContextChange(ctx)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && onContextChange(ctx)}
            >
              <div className="sidebar__item-avatar room">
                <IcHash size={14} />
              </div>
              <div className="sidebar__item-info">
                <div className="sidebar__item-top">
                  <span className="sidebar__item-name">#{room}</span>
                  {last && <span className="sidebar__item-time">{formatShortTime(last.timestamp)}</span>}
                </div>
                <div className="sidebar__item-meta">{previewText(last, 'Group chat')}</div>
              </div>
              {p?.starred && <IcStar size={12} filled className="sidebar__star-icon" />}
            </div>
          );
        })}

        {filterMode === 'all' &&
          (showJoinInput ? (
            <div style={{ padding: '6px 12px', display: 'flex', gap: 6 }}>
              <input
                id="quick-join-input"
                className="input-field"
                style={{ height: 32, fontSize: 12 }}
                placeholder="Group name…"
                value={newRoom}
                onChange={(e) => setNewRoom(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleJoinSubmit()}
                autoFocus
                maxLength={32}
              />
              <button
                type="button"
                className="btn btn-primary"
                style={{ height: 32, padding: '0 10px', fontSize: 12 }}
                onClick={handleJoinSubmit}
              >
                Join
              </button>
            </div>
          ) : (
            <button
              id="quick-join-room-btn"
              type="button"
              className="sidebar__quick-action"
              onClick={() => setShowJoinInput(true)}
            >
              <IcPlus size={13} /> Join a group…
            </button>
          ))}

        {/* Direct Messages */}
        {(visiblePeers.length > 0 || filterMode === 'all') && (
          <div className="sidebar__section-label" style={{ marginTop: 6 }}>
            <h4>Direct Messages</h4>
          </div>
        )}

        {filterMode === 'all' && visiblePeers.length === 0 && (
          <div className="text-xs text-secondary" style={{ padding: '6px 16px' }}>
            No other users online
          </div>
        )}

        {visiblePeers.map((peer) => {
          const ctx: ChatContext = { type: 'dm', peer };
          const last = getLastMessage(messages, ctx);
          const p = prefs[contextKey(ctx)];
          return (
            <div
              key={peer}
              id={`ctx-dm-${peer}`}
              className={`sidebar__item${isCtxDm(peer) ? ' active' : ''}`}
              onClick={() => onContextChange(ctx)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && onContextChange(ctx)}
            >
              <div className="sidebar__item-avatar">
                {initials(peer)}
                <span className="sidebar__online-dot" title="Online" />
              </div>
              <div className="sidebar__item-info">
                <div className="sidebar__item-top">
                  <span className="sidebar__item-name">{peer}</span>
                  {last && <span className="sidebar__item-time">{formatShortTime(last.timestamp)}</span>}
                </div>
                <div className="sidebar__item-meta">{previewText(last, 'Online')}</div>
              </div>
              {p?.starred && <IcStar size={12} filled className="sidebar__star-icon" />}
            </div>
          );
        })}
      </div>

      <div className="sidebar__footer">
        {filterMode === 'all' ? (
          <button type="button" className="sidebar__footer-btn" onClick={onOpenArchived}>
            <IcArchive size={14} />
            <span>View Archived Chats</span>
          </button>
        ) : (
          <button type="button" className="sidebar__footer-btn" onClick={onBackToChats}>
            <span>← Back to Recent Chats</span>
          </button>
        )}
      </div>
    </aside>
  );
}
