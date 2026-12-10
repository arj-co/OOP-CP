/**
 * SecurityView.tsx — everything the user can see and decide about encryption:
 * their recovery key, their devices, and which contacts they have verified.
 */
import { useEffect, useState } from 'react';
import type { SecurityActions } from '../hooks/useChatSocket';
import type { ContactView, SessionSnapshot } from '../crypto/session';

interface Props {
  security: SessionSnapshot | null;
  actions: SecurityActions;
  knownUsers?: string[];
}

const shortId = (value: string) => value.slice(0, 8);
const groupHex = (value: string) => value.match(/.{1,4}/g)?.join(' ') ?? value;
const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function useAction(): [boolean, string | null, (work: () => Promise<unknown>, done?: string) => Promise<void>, string | null] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      if (done) setNotice(done);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };
  return [busy, error, run, notice];
}

function SafetyCode({ contact }: { contact: ContactView }) {
  if (!contact.safetyCode) return null;
  return <div className="safety-code" data-testid={`safety-code-${contact.account}`}>{contact.safetyCode}</div>;
}

/** Modal shown when a message is waiting on the user to verify someone. */
export function VerifyContactDialog({ security, actions }: Props & { security: SessionSnapshot }) {
  const account = security.verificationRequests[0];
  const contact = security.contacts.find(item => item.account === account);
  const [busy, error, run] = useAction();
  useEffect(() => {
    if (account && !contact?.safetyCode) void actions.describeContact(account).catch(() => undefined);
  }, [account, contact?.safetyCode, actions]);
  if (!account) return null;
  const changed = contact?.state === 'changed';
  return (
    <div className="modal-overlay modal-overlay--top" role="dialog" aria-modal="true" aria-labelledby="verify-title">
      <div className="modal-card verify-dialog">
        <h2 id="verify-title">{changed ? `${account}'s security key changed` : `Verify ${account}`}</h2>
        <p className="security-text">
          {changed
            ? `${account} reset their encryption identity, or someone is impersonating them. Compare the new code before you continue.`
            : `Ask ${account} to open Security and read you their code, in person or on a call. Both screens must show the same digits.`}
        </p>
        {contact?.state === 'no_keys'
          ? <p className="security-text">{account} has not signed in with encrypted chat yet.</p>
          : contact ? <SafetyCode contact={contact} /> : <p className="security-text">Loading code…</p>}
        {error && <p className="security-error" role="alert">{error}</p>}
        <div className="verify-dialog__actions">
          <button className="btn btn-secondary" id="verify-decline" disabled={busy} onClick={() => actions.declineVerification(account)}>
            Not now
          </button>
          <button
            className="btn btn-primary" id="verify-confirm"
            disabled={busy || !contact?.fingerprint || !contact.safetyCode}
            onClick={() => run(() => actions.verifyContact(account, contact!.fingerprint!))}
          >
            The codes match
          </button>
        </div>
      </div>
    </div>
  );
}

export default function SecurityView({ security, actions, knownUsers = [] }: Props) {
  const [recoveryInput, setRecoveryInput] = useState('');
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeKey, setRevokeKey] = useState('');
  const [lookup, setLookup] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const [busy, error, run, notice] = useAction();

  if (!security) {
    return (
      <main className="security-view">
        <header className="security-view__header"><h1>Security</h1></header>
        <p className="security-text">Sign in to load this browser's encryption keys.</p>
      </main>
    );
  }

  const locked = security.status !== 'ready';
  const lockedTitle: Record<SessionSnapshot['status'], string> = {
    ready: '',
    needs_link: 'Link this browser to your account',
    revoked: 'This device was removed from your account',
    identity_changed: 'Your account key on the server is not the one this browser trusts',
  };
  const lockedBody: Record<SessionSnapshot['status'], string> = {
    ready: '',
    needs_link: 'Your account already has encrypted devices. Enter the recovery key you saved on your first device. Until then this browser cannot read or send encrypted messages.',
    revoked: 'Enter your recovery key to add it back, or sign out.',
    identity_changed: 'If you reset your identity on another device, enter the new recovery key. Otherwise the server may be misbehaving; do not continue.',
  };
  const others = knownUsers.filter(name => name.toLowerCase() !== security.account && !security.contacts.some(c => c.account === name.toLowerCase()));

  return (
    <main className="security-view">
      <header className="security-view__header">
        <h1>Security</h1>
        <span className={`security-pill ${locked ? 'security-pill--warn' : 'security-pill--ok'}`} id="security-status">
          {locked ? 'Encryption locked' : 'End-to-end encrypted'}
        </span>
      </header>

      {error && <p className="security-error" role="alert">{error}</p>}
      {notice && <p className="security-notice" role="status">{notice}</p>}

      {locked && (
        <section className="security-card security-card--warn">
          <h2>{lockedTitle[security.status]}</h2>
          <p className="security-text">{lockedBody[security.status]}</p>
          <form
            className="security-row"
            onSubmit={event => {
              event.preventDefault();
              void run(async () => {
                const result = await actions.linkDevice(recoveryInput);
                setRecoveryInput('');
                return result;
              }, 'This browser is linked. Earlier messages were restored from your encrypted backup.');
            }}
          >
            <input
              id="recovery-key-input" className="input-field security-mono" placeholder="XXXX-XXXX-XXXX-…"
              value={recoveryInput} onChange={event => setRecoveryInput(event.target.value)} autoComplete="off" spellCheck={false}
            />
            <button className="btn btn-primary" id="link-device-btn" disabled={busy || recoveryInput.trim().length < 52}>Link this browser</button>
          </form>
          <details className="security-details">
            <summary>I lost my recovery key</summary>
            <p className="security-text">
              You can start over with a new identity. Your contacts will be warned and must verify you again,
              and messages from before the reset stay unreadable on this browser.
            </p>
            {confirmReset
              ? <button className="btn btn-danger" id="reset-identity-confirm" disabled={busy} onClick={() => run(() => actions.resetIdentity(), 'New identity created. Save the new recovery key below.')}>Yes, reset my identity</button>
              : <button className="btn btn-secondary" id="reset-identity-btn" onClick={() => setConfirmReset(true)}>Reset identity…</button>}
          </details>
        </section>
      )}

      {security.unsavedRecoveryKey && (
        <section className="security-card security-card--accent">
          <h2>Save your recovery key</h2>
          <p className="security-text">
            This key is the only way to add another device or recover your messages. It never leaves this browser,
            and the server cannot reset it for you. Write it down or put it in a password manager.
          </p>
          <div className="recovery-key security-mono" id="recovery-key">{security.unsavedRecoveryKey}</div>
          <div className="security-row">
            <button className="btn btn-secondary" onClick={() => void navigator.clipboard?.writeText(security.unsavedRecoveryKey!)}>Copy</button>
            <button className="btn btn-primary" id="recovery-key-saved" disabled={busy} onClick={() => run(() => actions.confirmRecoveryKeySaved())}>I saved it</button>
          </div>
        </section>
      )}

      <section className="security-card">
        <h2>Your devices</h2>
        <p className="security-text">Messages are encrypted for each device listed here. Removing one stops it from reading anything sent afterwards.</p>
        <ul className="security-list" id="device-list">
          {security.devices.map(device => (
            <li key={device.id} className="security-list__item">
              <div>
                <strong>{device.current ? 'This browser' : `Device ${shortId(device.id)}`}</strong>
                <span className="security-sub security-mono" style={{ marginLeft: 10 }}>{groupHex(device.fingerprint.slice(0, 16))} · added {day(device.added_at)}</span>
              </div>
              {!device.current && !locked && (
                revoking === device.id ? (
                  <form
                    className="security-row"
                    onSubmit={event => {
                      event.preventDefault();
                      void run(async () => {
                        await actions.revokeDevice(device.id, revokeKey);
                        setRevoking(null);
                        setRevokeKey('');
                      }, 'Device removed.');
                    }}
                  >
                    <input className="input-field security-mono" id="revoke-key-input" placeholder="Recovery key" value={revokeKey} onChange={event => setRevokeKey(event.target.value)} autoComplete="off" />
                    <button className="btn btn-danger" id="revoke-confirm" disabled={busy || revokeKey.trim().length < 52}>Remove</button>
                    <button type="button" className="btn btn-ghost" onClick={() => setRevoking(null)}>Cancel</button>
                  </form>
                ) : <button className="btn btn-secondary" data-revoke={device.id} onClick={() => setRevoking(device.id)}>Remove…</button>
              )}
            </li>
          ))}
          {security.devices.length === 0 && <li className="security-list__item security-sub">No device list loaded.</li>}
        </ul>
        {!locked && (
          <div className="security-row">
            <button className="btn btn-secondary" id="backup-now" disabled={busy} onClick={() => run(async () => {
              const count = await actions.backupNow();
              return count;
            }, 'Encrypted backup uploaded.')}>Back up messages now</button>
            <span className="security-sub">Backups are encrypted with your recovery key before upload.</span>
          </div>
        )}
        {security.accountFingerprint && (
          <p className="security-sub security-mono" id="account-fingerprint">Account key {groupHex(security.accountFingerprint.slice(0, 32))}</p>
        )}
      </section>

      <section className="security-card">
        <h2>Verified contacts</h2>
        <p className="security-text">
          Compare the code with the other person outside this app. If it matches on both screens, nobody, including this server, is sitting between you.
        </p>
        <ul className="security-list" id="contact-list">
          {security.contacts.map(contact => (
            <li key={contact.account} className="security-list__item security-list__item--stack">
              <div className="security-row security-row--between">
                <strong>{contact.account}</strong>
                <span className={`security-pill security-pill--${contact.state === 'verified' ? 'ok' : contact.state === 'changed' ? 'danger' : 'muted'}`}>
                  {contact.state === 'verified' ? 'Verified' : contact.state === 'changed' ? 'Key changed' : contact.state === 'no_keys' ? 'No keys yet' : 'Not verified'}
                </span>
              </div>
              <SafetyCode contact={contact} />
              {!locked && contact.fingerprint && contact.safetyCode && contact.state !== 'verified' && (
                <div className="security-row">
                  <button className="btn btn-primary" data-verify={contact.account} disabled={busy} onClick={() => run(() => actions.verifyContact(contact.account, contact.fingerprint!))}>
                    The codes match
                  </button>
                </div>
              )}
              {!contact.safetyCode && contact.state !== 'no_keys' && (
                <button className="btn btn-ghost" onClick={() => void actions.describeContact(contact.account)}>Show code</button>
              )}
            </li>
          ))}
          {security.contacts.length === 0 && <li className="security-list__item security-sub">Nobody verified yet.</li>}
        </ul>
        {!locked && (
          <form className="security-row" onSubmit={event => { event.preventDefault(); if (lookup.trim()) { void run(() => actions.describeContact(lookup.trim())); setLookup(''); } }}>
            <input className="input-field" id="contact-lookup" list="security-known-users" placeholder="Username to verify" value={lookup} onChange={event => setLookup(event.target.value)} />
            <datalist id="security-known-users">{others.map(name => <option key={name} value={name} />)}</datalist>
            <button className="btn btn-secondary" id="contact-lookup-btn" disabled={busy || !lookup.trim()}>Show code</button>
          </form>
        )}
      </section>
    </main>
  );
}
