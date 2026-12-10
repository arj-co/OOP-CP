/**
 * LoginModal.tsx — Connect + register overlay.
 * Username validation mirrors server rules: 1–32 chars, [a-zA-Z0-9_-].
 */
import { useState, useRef, type KeyboardEvent, useEffect } from 'react';
import type { ConnectionStatus } from '../types';
import { IcLogo } from './icons';

interface LoginModalProps {
  status: ConnectionStatus;
  error: string | null;        // last registration error from server
  onConnect: (bridgeUrl: string, username: string, password: string, mode: 'login' | 'register') => void;
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;

export default function LoginModal({ status, error, onConnect }: LoginModalProps) {
  const [bridgeUrl, setBridgeUrl] = useState(
    import.meta.env.VITE_CHAT_BRIDGE_URL || `wss://${window.location.hostname}:8081`
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [localError, setLocalError] = useState('');
  const usernameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    usernameRef.current?.focus();
  }, []);

  const isConnecting = status === 'connecting';
  const serverError = error && !localError ? error : null;

  const validate = (uname: string, secret: string): string => {
    if (!uname) return 'Username is required';
    if (!USERNAME_PATTERN.test(uname)) {
      if (uname.length > 32) return 'Maximum 32 characters';
      return 'Only letters, digits, _ and - are allowed';
    }
    if (mode === 'register' && new TextEncoder().encode(secret).length < 8) {
      return 'Use a passphrase of at least 8 UTF-8 bytes';
    }
    if (!secret || new TextEncoder().encode(secret).length > 256) {
      return 'Password must be 1–256 UTF-8 bytes';
    }
    return '';
  };

  const handleSubmit = () => {
    const trimmed = username.trim();
    const err = validate(trimmed, password);
    if (err) { setLocalError(err); return; }
    if (!bridgeUrl.trim().startsWith('wss://')) {
      setLocalError('Secure bridge URL must start with wss://');
      return;
    }
    setLocalError('');
    onConnect(bridgeUrl.trim(), trimmed, password, mode);
    setPassword('');
  };

  const handleKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') handleSubmit();
  };

  const displayError = localError || serverError;

  return (
    <div className="modal-overlay">
      <div className="modal-card">
        <div className="modal-card__logo">
          <IcLogo size={24} />
        </div>

        <h1 className="modal-card__title">ChatDesk</h1>
        <p className="modal-card__subtitle">
          Private by default. Messages, files and calls are encrypted on your device.
        </p>

        <div className="modal-card__form">
          <div className="form-group">
            <label className="form-label" htmlFor="bridge-url">Bridge URL</label>
            <input
              id="bridge-url"
              className="input-field"
              type="text"
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
              onKeyDown={handleKey}
              disabled={isConnecting}
              spellCheck={false}
              autoComplete="off"
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="login-username">Username</label>
            <input
              id="login-username"
              ref={usernameRef}
              className="input-field"
              type="text"
              placeholder="Letters, digits, _ or - (max 32)"
              value={username}
              onChange={(e) => { setUsername(e.target.value); setLocalError(''); }}
              onKeyDown={handleKey}
              disabled={isConnecting}
              autoComplete="off"
              maxLength={32}
            />
            <label className="form-label" htmlFor="login-password">Passphrase</label>
            <input
              id="login-password"
              className="input-field"
              type="password"
              placeholder={mode === 'register' ? 'At least 8 UTF-8 bytes' : 'Your account passphrase'}
              value={password}
              onChange={(e) => { setPassword(e.target.value); setLocalError(''); }}
              onKeyDown={handleKey}
              disabled={isConnecting}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              maxLength={256}
            />
            {displayError && (
              <span className="form-error" role="alert">{displayError}</span>
            )}
          </div>

          <button
            id="connect-btn"
            className="btn btn-primary w-full"
            style={{ height: 40, marginTop: 4 }}
            onClick={handleSubmit}
            disabled={isConnecting}
          >
            {isConnecting ? 'Connecting…' : mode === 'register' ? 'Create Account' : 'Sign In'}
          </button>

          <button
            type="button"
            className="btn btn-secondary w-full"
            onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setLocalError(''); }}
            disabled={isConnecting}
          >
            {mode === 'login' ? 'Create a new account' : 'I already have an account'}
          </button>

          <p className="text-xs text-secondary" style={{ textAlign: 'center', marginTop: 4 }}>
            Your keys stay in this browser. The server only relays ciphertext.
          </p>
        </div>
      </div>
    </div>
  );
}
