/**
 * SettingsView.tsx — Clean consumer settings view.
 * Shows account info, notification/UI preferences, and sign out.
 */
import type { ConnectionStatus } from '../types';
import { IcLogout, IcMenu } from './icons';

interface SettingsViewProps {
  username: string;
  status: ConnectionStatus;
  onDisconnect: () => void;
  onOpenMobileNav?: () => void;
}

export default function SettingsView({
  username,
  status,
  onDisconnect,
  onOpenMobileNav,
}: SettingsViewProps) {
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
          <h2>Settings</h2>
        </div>
      </div>

      <div className="workspace__body" style={{ padding: 24, overflowY: 'auto' }}>
        <div className="settings-container">
          <section className="settings-card">
            <h3>Account</h3>
            <div className="settings-row">
              <div>
                <div className="settings-row__label">Signed in as</div>
                <div className="settings-row__value">{username || 'Guest'}</div>
              </div>
              <span className={`status-pill ${status === 'connected' ? 'online' : 'offline'}`}>
                {status === 'connected' ? 'Connected' : status}
              </span>
            </div>
            <div style={{ marginTop: 14 }}>
              <button type="button" className="btn btn-danger" onClick={onDisconnect}>
                <IcLogout size={15} />
                <span>Sign Out</span>
              </button>
            </div>
          </section>

          <section className="settings-card">
            <h3>Privacy &amp; Media</h3>
            <p className="text-sm text-secondary" style={{ lineHeight: 1.6 }}>
              Direct messages, group chats, attachments, call setup and group meeting video are
              end-to-end encrypted in this browser. The Global channel is not. Manage devices and
              verified contacts under Security.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
