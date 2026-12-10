/**
 * PeopleView.tsx — Clean Contacts directory showing online users with direct messaging.
 */
import { useMemo } from 'react';
import type { ChatContext, NavView, PresenceEvent } from '../types';
import { IcMenu, IcMessage, IcRefresh, IcUser } from './icons';

interface PeopleViewProps {
  username: string;
  onlineUsers: string[];
  totalUsers: number;
  userListPage?: number;
  userListTotalPages?: number;
  presenceEvents: PresenceEvent[];
  onRequestUsers: (page?: number) => void;
  onOpenDm: (peer: string) => void;
  onViewChange: (view: NavView) => void;
  onContextChange: (ctx: ChatContext) => void;
  onOpenMobileNav?: () => void;
}

const initials = (name: string) => name.slice(0, 2).toUpperCase();

const AVATAR_COLORS = [
  { bg: '#E3EAFC', color: '#4663D8' },
  { bg: '#EEE9F5', color: '#6B4E9E' },
  { bg: '#E6F0FF', color: '#2451A8' },
  { bg: '#DFF5EA', color: '#22A06B' },
  { bg: '#F5E6EE', color: '#A82462' },
];
const avatarColor = (name: string) => AVATAR_COLORS[name.charCodeAt(0) % AVATAR_COLORS.length];

export default function PeopleView({
  username,
  onlineUsers,
  totalUsers,
  onRequestUsers,
  onOpenDm,
  onOpenMobileNav,
}: PeopleViewProps) {
  const others = useMemo(
    () => onlineUsers.filter((u) => u !== username),
    [onlineUsers, username]
  );

  return (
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <IcUser size={18} />
            <h2>Contacts</h2>
          </div>
          <span className="chip accent" title="Online users">
            {totalUsers || onlineUsers.length} online
          </span>
        </div>
        <div className="workspace__header-right">
          <button
            id="refresh-people-btn"
            type="button"
            className="btn btn-ghost btn-icon"
            title="Refresh contacts"
            onClick={() => onRequestUsers()}
            aria-label="Refresh contacts"
          >
            <IcRefresh size={14} />
          </button>
        </div>
      </div>

      <div className="workspace__body" style={{ overflowY: 'auto', padding: '20px 24px' }}>
        {others.length === 0 ? (
          <div className="empty-state" style={{ marginTop: 40 }}>
            <div className="empty-state__title">No other contacts online</div>
            <div className="empty-state__desc">
              When other users sign in, they will appear here for direct messaging and calls.
            </div>
          </div>
        ) : (
          <div className="people-grid">
            {others.map((user) => {
              const col = avatarColor(user);
              return (
                <div key={user} className="person-card">
                  <div
                    className="person-card__avatar"
                    style={{ background: col.bg, color: col.color }}
                  >
                    {initials(user)}
                  </div>
                  <div className="person-card__info">
                    <div className="person-card__name">{user}</div>
                    <div className="person-card__status">
                      <span className="status-pill online">Online</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ height: 32, padding: '0 12px', fontSize: 12 }}
                    onClick={() => onOpenDm(user)}
                  >
                    <IcMessage size={13} />
                    <span>Message</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
