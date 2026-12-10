/**
 * NavRail.tsx — Compact left navigation sidebar (desktop) / collapsible drawer (mobile).
 * Groups Main navigation (Chats, Groups, Contacts), Secondary (Starred, Archived),
 * and Bottom section (Settings, Current user profile).
 */
import React from 'react';
import type { ConnectionStatus, NavView } from '../types';
import {
  IcArchive,
  IcChat,
  IcClose,
  IcLogo,
  IcLogout,
  IcPeople,
  IcPlus,
  IcRoom,
  IcSettings,
  IcShield,
  IcStar,
} from './icons';

interface NavRailProps {
  activeView: NavView;
  onViewChange: (v: NavView) => void;
  onNewChat: () => void;
  username: string | null;
  status: ConnectionStatus;
  onDisconnect: () => void;
  starredCount?: number;
  archivedCount?: number;
  /** True when encryption needs the user's attention (unlinked device, key to save, pending verification). */
  securityAttention?: boolean;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

const MAIN_NAV: { view: NavView; label: string; Icon: React.FC<{ size?: number }> }[] = [
  { view: 'chats', label: 'Chats', Icon: IcChat },
  { view: 'groups', label: 'Groups', Icon: IcRoom },
  { view: 'contacts', label: 'Contacts', Icon: IcPeople },
];

const SECONDARY_NAV: { view: NavView; label: string; Icon: React.FC<{ size?: number }> }[] = [
  { view: 'starred', label: 'Starred', Icon: IcStar },
  { view: 'archived', label: 'Archived', Icon: IcArchive },
];

const initials = (name: string) => name.slice(0, 2).toUpperCase();

export default function NavRail({
  activeView,
  onViewChange,
  onNewChat,
  username,
  status,
  onDisconnect,
  starredCount = 0,
  archivedCount = 0,
  securityAttention,
  mobileOpen = false,
  onCloseMobile,
}: NavRailProps) {
  const handleSelect = (view: NavView) => {
    onViewChange(view);
    onCloseMobile?.();
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="nav-backdrop"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}
      <nav
        className={`nav-sidebar${mobileOpen ? ' open' : ''}`}
        aria-label="Main navigation"
      >
        {/* Brand Header */}
        <div className="nav-sidebar__brand">
          <div className="nav-sidebar__logo" aria-hidden="true">
            <IcLogo size={18} />
          </div>
          <span className="nav-sidebar__brand-name">ChatDesk</span>
          {mobileOpen && (
            <button
              type="button"
              className="btn btn-ghost btn-icon nav-sidebar__close-mobile"
              onClick={onCloseMobile}
              aria-label="Close navigation"
            >
              <IcClose size={16} />
            </button>
          )}
        </div>

        {/* Primary New Chat CTA */}
        <div className="nav-sidebar__cta-wrap">
          <button
            id="new-chat-btn"
            type="button"
            className="btn btn-primary nav-sidebar__new-chat"
            onClick={() => {
              onCloseMobile?.();
              onNewChat();
            }}
          >
            <IcPlus size={15} />
            <span>New Chat</span>
          </button>
        </div>

        {/* Main Navigation */}
        <div className="nav-sidebar__section">
          {MAIN_NAV.map(({ view, label, Icon }) => (
            <button
              key={view}
              id={`nav-${view}`}
              type="button"
              className={`nav-sidebar__item${activeView === view ? ' active' : ''}`}
              aria-current={activeView === view ? 'page' : undefined}
              onClick={() => handleSelect(view)}
            >
              <Icon size={17} />
              <span className="nav-sidebar__item-label">{label}</span>
            </button>
          ))}
        </div>

        <div className="nav-sidebar__divider" />

        {/* Secondary Navigation */}
        <div className="nav-sidebar__section">
          {SECONDARY_NAV.map(({ view, label, Icon }) => {
            const count = view === 'starred' ? starredCount : archivedCount;
            return (
              <button
                key={view}
                id={`nav-${view}`}
                type="button"
                className={`nav-sidebar__item${activeView === view ? ' active' : ''}`}
                aria-current={activeView === view ? 'page' : undefined}
                onClick={() => handleSelect(view)}
              >
                <Icon size={17} />
                <span className="nav-sidebar__item-label">{label}</span>
                {count > 0 && <span className="nav-sidebar__badge">{count}</span>}
              </button>
            );
          })}
        </div>

        {/* Bottom Section: Settings + User Profile */}
        <div className="nav-sidebar__bottom">
          <button
            id="nav-security"
            type="button"
            className={`nav-sidebar__item${activeView === 'security' ? ' active' : ''}`}
            aria-current={activeView === 'security' ? 'page' : undefined}
            onClick={() => handleSelect('security')}
          >
            <IcShield size={17} />
            <span className="nav-sidebar__item-label">Security</span>
            {securityAttention && <span className="nav-sidebar__badge" aria-label="Needs attention">!</span>}
          </button>

          <button
            id="nav-settings"
            type="button"
            className={`nav-sidebar__item${activeView === 'settings' ? ' active' : ''}`}
            aria-current={activeView === 'settings' ? 'page' : undefined}
            onClick={() => handleSelect('settings')}
          >
            <IcSettings size={17} />
            <span className="nav-sidebar__item-label">Settings</span>
          </button>

          <div className="nav-sidebar__profile">
            <div className="nav-sidebar__avatar-wrap">
              <div
                className="nav-sidebar__avatar"
                title={username ?? 'Not connected'}
              >
                {username ? initials(username) : '?'}
              </div>
              <span
                className={`nav-sidebar__status-dot ${
                  status === 'connected'
                    ? 'online'
                    : status === 'connecting'
                    ? 'connecting'
                    : 'offline'
                }`}
                title={status}
              />
            </div>
            <div className="nav-sidebar__user-meta">
              <div className="nav-sidebar__user-name">{username ?? 'Guest'}</div>
              <div className="nav-sidebar__user-status">
                {status === 'connected' ? 'Online' : status}
              </div>
            </div>
            {username && (
              <button
                id="disconnect-btn"
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={onDisconnect}
                title="Sign out"
                aria-label="Sign out"
              >
                <IcLogout size={15} />
              </button>
            )}
          </div>
        </div>
      </nav>
    </>
  );
}
