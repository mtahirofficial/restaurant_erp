import React from 'react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@tauri-apps/api/core';
import {
  checkDevicePairingStatus,
  refreshGrantWhenOnline,
  installDesktopSessionRefresh,
  requestDevicePairing,
  signIn,
  signOut,
  ApiUnavailableError,
  type CachedAuth,
} from './auth';
import {
  getPairingMetadata,
  resetPairingToUnpaired,
  savePendingPairing,
  shortDeviceLabel,
  type DevicePairingState,
} from './device-config';
import { PosApp } from './pos/PosApp';
import './style.css';

function App() {
  const [desktopRuntime, setDesktopRuntime] = React.useState(() => isTauri());
  const initialPairing = React.useMemo(() => getPairingMetadata(), []);
  const [terminalId] = React.useState(initialPairing.deviceId);
  const [pairingState, setPairingState] = React.useState<DevicePairingState>(initialPairing.state);
  const [requestToken, setRequestToken] = React.useState(initialPairing.requestToken);
  const [pairingOrgCode, setPairingOrgCode] = React.useState(initialPairing.organizationCode);
  const [pairingDeviceName, setPairingDeviceName] = React.useState(initialPairing.deviceName);
  const [rejectionReason, setRejectionReason] = React.useState(initialPairing.rejectionReason);
  const [pairingBusy, setPairingBusy] = React.useState(false);
  const [pairingError, setPairingError] = React.useState('');
  const [message, setMessage] = React.useState('Sign in with your staff email and password.');
  const [cached, setCached] = React.useState<CachedAuth | null>(null);
  const sessionRef = React.useRef<CachedAuth | null>(null);
  const signedIn = !!cached;
  function updateSession(session: CachedAuth | null) {
    sessionRef.current = session;
    setCached(session);
  }
  React.useEffect(() => {
    if (!signedIn) return;
    return installDesktopSessionRefresh(
      () => sessionRef.current,
      (session) => {
        updateSession(session);
        if (!session) {
          setShowPassword(false);
          setMessage('Your session expired. Sign in again.');
        }
      },
    );
  }, [signedIn]);
  const [busy, setBusy] = React.useState(false);
  const submitInFlightRef = React.useRef(false);
  const [error, setError] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const emailId = React.useId();
  const passwordId = React.useId();
  const orgCodeId = React.useId();
  const deviceNameId = React.useId();
  React.useEffect(() => {
    if (!isTauri()) {
      setDesktopRuntime(false);
      setMessage('Run the native desktop app to use the local restaurant POS.');
      return;
    }
    setDesktopRuntime(true);
  }, []);

  const pollPairingStatus = React.useCallback(async () => {
    if (pairingState !== 'pending' || !requestToken || !navigator.onLine) return;
    setPairingError('');
    try {
      const result = await checkDevicePairingStatus({ deviceId: terminalId, requestToken });
      if (result.status === 'approved') {
        savePendingPairing({
          deviceId: terminalId,
          organizationCode: pairingOrgCode,
          deviceName: pairingDeviceName || 'POS Terminal',
          status: 'approved',
        });
        setRequestToken('');
        setRejectionReason('');
        setPairingState('approved');
        setMessage('Device approved. Sign in with your staff email and password.');
      } else if (result.status === 'rejected') {
        savePendingPairing({
          deviceId: terminalId,
          organizationCode: pairingOrgCode,
          deviceName: pairingDeviceName || 'POS Terminal',
          status: 'rejected',
          rejectionReason: result.rejectionReason ?? null,
        });
        setRequestToken('');
        setRejectionReason(result.rejectionReason ?? '');
        setPairingState('rejected');
      }
    } catch (cause) {
      if (!(cause instanceof ApiUnavailableError)) {
        setPairingError(cause instanceof Error ? cause.message : 'Could not check status.');
      }
    }
  }, [pairingDeviceName, pairingOrgCode, pairingState, requestToken, terminalId]);

  React.useEffect(() => {
    if (pairingState !== 'pending' || !requestToken) return;
    void pollPairingStatus();
    const timer = window.setInterval(() => void pollPairingStatus(), 5_000);
    return () => window.clearInterval(timer);
  }, [pairingState, pollPairingStatus, requestToken]);

  React.useEffect(() => {
    const reconnect = () => {
      if (cached) {
        void refreshGrantWhenOnline(cached)
          .then((updated) => {
            if (sessionRef.current?.accessToken !== cached.accessToken) return;
            if (!updated) {
              updateSession(null);
              setShowPassword(false);
              setMessage('The API revoked this account or device. Sign in again.');
            } else {
              updateSession(updated);
              setMessage('Connection restored. POS authorization refreshed.');
            }
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [cached]);
  React.useEffect(() => {
    if (!cached) return;
    const timer = window.setInterval(() => {
      if (!navigator.onLine) return;
      void refreshGrantWhenOnline(cached)
        .then((updated) => {
          if (sessionRef.current?.accessToken !== cached.accessToken) return;
          if (updated) updateSession(updated);
          else {
            updateSession(null);
            setShowPassword(false);
            setMessage('Your session expired. Sign in again.');
          }
        })
        .catch(() => undefined);
    }, 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [cached]);

  async function submitPairingRequest(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pairingBusy) return;
    setPairingError('');
    setPairingBusy(true);
    const fields = new FormData(event.currentTarget);
    const orgCode = String(fields.get('organizationCode') ?? '').trim();
    const deviceName = String(fields.get('deviceName') ?? '').trim() || 'POS Terminal';
    try {
      if (!navigator.onLine) throw new ApiUnavailableError();
      const result = await requestDevicePairing({
        deviceId: terminalId,
        organizationCode: orgCode,
        deviceName,
      });
      setPairingOrgCode(orgCode);
      setPairingDeviceName(deviceName);
      savePendingPairing({
        deviceId: terminalId,
        organizationCode: orgCode,
        deviceName,
        requestToken: result.requestToken,
        status: result.status,
      });
      if (result.status === 'approved') {
        setRequestToken('');
        setRejectionReason('');
        setPairingState('approved');
        setMessage('Device approved. Sign in with your staff email and password.');
      } else {
        setRequestToken(result.requestToken ?? '');
        setRejectionReason('');
        setPairingState('pending');
      }
    } catch (cause) {
      setPairingError(cause instanceof Error ? cause.message : 'Could not submit pairing request.');
    } finally {
      setPairingBusy(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    setBusy(true);
    setError('');
    const fields = new FormData(event.currentTarget);
    const credentials = {
      email: String(fields.get('email') ?? '').trim(),
      password: String(fields.get('password') ?? ''),
    };
    try {
      if (!navigator.onLine) throw new ApiUnavailableError();
      const saved = await signIn(credentials);
      setShowPassword(false);
      updateSession(saved);
      setMessage('Signed in through the ERP API.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign in failed.');
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function logout() {
    if (cached) await signOut(cached);
    updateSession(null);
    setShowPassword(false);
    setMessage('Signed out.');
  }

  if (!desktopRuntime)
    return (
      <main className="login-shell">
        <section className="login-panel">
          <div className="brand-mark">R</div>
          <p className="eyebrow">RESTAURANT POS</p>
          <h1>Open the desktop app</h1>
          <p className="muted">
            POS sign-in uses this computer’s local SQLite database and is available in the Tauri
            desktop window, not in a browser tab.
          </p>
        </section>
      </main>
    );

  if (cached)
    return (
      <PosApp
        grant={cached.grant}
        csrfToken={cached.csrfToken}
        accessToken={cached.accessToken}
        onLogout={() => void logout()}
      />
    );

  if (pairingState === 'unpaired')
    return (
      <main key="device-request" className="login-shell">
        <section className="login-panel">
          <div className="brand-mark">R</div>
          <p className="eyebrow">DEVICE SETUP</p>
          <h1>Pair this POS terminal</h1>
          <p className="muted">
            This computer generated a unique terminal ID automatically. Enter your restaurant
            pairing code to request Owner approval.
          </p>
          <form
            key="device-request-form"
            className="login-form"
            onSubmit={(e) => void submitPairingRequest(e)}
          >
            <label htmlFor={orgCodeId}>
              Restaurant pairing code
              <input
                key="pairing-org-input"
                id={orgCodeId}
                name="organizationCode"
                defaultValue={pairingOrgCode}
                placeholder="Shown in Owner Settings → POS Devices"
                required
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label htmlFor={deviceNameId}>
              Terminal name
              <input
                key="pairing-name-input"
                id={deviceNameId}
                name="deviceName"
                defaultValue={pairingDeviceName}
                placeholder="e.g. Front Counter POS"
                maxLength={191}
                autoComplete="off"
              />
            </label>
            {pairingError && (
              <p role="alert" className="error-banner">
                {pairingError}
              </p>
            )}
            <button
              type="submit"
              className="button button-primary button-wide"
              disabled={pairingBusy}
            >
              {pairingBusy ? 'Submitting request…' : 'Request Owner approval'}
            </button>
          </form>
          <div className="login-device-bar">
            <span title={`Terminal UUID: ${terminalId}`}>
              Terminal {shortDeviceLabel(terminalId)}
            </span>
          </div>
        </section>
      </main>
    );

  if (pairingState === 'pending')
    return (
      <main key="device-pending" className="login-shell">
        <section className="login-panel">
          <div className="brand-mark">R</div>
          <p className="eyebrow">APPROVAL PENDING</p>
          <h1>Waiting for Owner approval</h1>
          <p className="muted">
            Your restaurant owner can approve terminal{' '}
            <strong>{shortDeviceLabel(terminalId)}</strong> in{' '}
            <strong>Settings → POS Devices</strong>. Staff sign-in opens automatically once
            approved.
          </p>
          {pairingError && (
            <p role="alert" className="error-banner">
              {pairingError}
            </p>
          )}
          <div className="login-form">
            <button
              type="button"
              className="button button-primary button-wide"
              onClick={() => void pollPairingStatus()}
            >
              Check approval status
            </button>
            <button
              type="button"
              className="button button-secondary button-wide"
              onClick={() => {
                resetPairingToUnpaired();
                setRequestToken('');
                setPairingError('');
                setPairingState('unpaired');
              }}
            >
              Edit request
            </button>
          </div>
          <div className="login-device-bar">
            <span title={`Terminal UUID: ${terminalId}`}>
              Terminal {shortDeviceLabel(terminalId)} · {pairingDeviceName || 'POS Terminal'}
            </span>
          </div>
        </section>
      </main>
    );

  if (pairingState === 'rejected')
    return (
      <main key="device-rejected" className="login-shell">
        <section className="login-panel">
          <div className="brand-mark">R</div>
          <p className="eyebrow">ACCESS NOT APPROVED</p>
          <h1>Device not authorized</h1>
          <p className="muted">
            {rejectionReason
              ? rejectionReason
              : 'This terminal request was rejected by the restaurant owner.'}
          </p>
          <div className="login-form">
            <button
              type="button"
              className="button button-primary button-wide"
              onClick={() => {
                resetPairingToUnpaired();
                setRejectionReason('');
                setPairingError('');
                setPairingState('unpaired');
              }}
            >
              Submit new request
            </button>
          </div>
          <div className="login-device-bar">
            <span title={`Terminal UUID: ${terminalId}`}>
              Terminal {shortDeviceLabel(terminalId)}
            </span>
          </div>
        </section>
      </main>
    );

  return (
    <main key="staff-login" className="login-shell">
      <section className="login-panel">
        <div className="brand-mark">R</div>
        <p className="eyebrow">RESTAURANT POS</p>
        <h1>Welcome back</h1>
        <p className="muted">{message}</p>
        <form key="staff-login-form" className="login-form" onSubmit={(e) => void submit(e)}>
          <label htmlFor={emailId}>
            Email
            <input
              key="staff-email-input"
              id={emailId}
              name="email"
              type="email"
              required
              autoComplete="email"
            />
          </label>
          <label htmlFor={passwordId}>
            Password
            <span className="password-field">
              <input
                key="staff-password-input"
                id={passwordId}
                name="password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
              />
              <button
                type="button"
                className="password-toggle"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                aria-controls={passwordId}
                title={showPassword ? 'Hide password' : 'Show password'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowPassword((current) => !current)}
              >
                {showPassword ? (
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M10.58 10.58a2 2 0 0 0 2.83 2.83" />
                    <path d="M9.88 5.09A10.94 10.94 0 0 1 12 4.9c5.19 0 9.27 3.47 10.5 7.1a11.77 11.77 0 0 1-3.16 4.78" />
                    <path d="M6.61 6.61A11.77 11.77 0 0 0 1.5 12c1.23 3.63 5.31 7.1 10.5 7.1 1.66 0 3.24-.35 4.65-.97" />
                    <path d="m3 3 18 18" />
                  </svg>
                ) : (
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M1.5 12C2.73 8.37 6.81 4.9 12 4.9s9.27 3.47 10.5 7.1c-1.23 3.63-5.31 7.1-10.5 7.1S2.73 15.63 1.5 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </span>
          </label>
          {error && (
            <p role="alert" className="error-banner">
              {error}
            </p>
          )}
          <button className="button button-primary button-wide" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in to POS'}
          </button>
        </form>
        <div className="login-device-bar">
          <span title={`Terminal UUID: ${terminalId}`}>
            Terminal {shortDeviceLabel(terminalId)}
          </span>
        </div>
        <p className="login-footnote">
          <span className={navigator.onLine ? 'status-dot online' : 'status-dot offline'} />
          {navigator.onLine ? 'API connection available' : 'Connect to the ERP API to sign in'}
        </p>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
