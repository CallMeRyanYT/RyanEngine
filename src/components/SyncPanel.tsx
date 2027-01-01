import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { QRCodeSVG } from 'qrcode.react';
import {
  Crosshair,
  Hand,
  Laptop,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react';
import { windowsApp } from '../services/updates';
import type { RelayConnectionState } from '../services/relayClient';
import {
  checkAccessibilityEnabled,
  checkBoardCalibrated,
  isAndroidApp,
  openAccessibilitySettings,
  startBoardCalibration,
  type MobileAutoMoveMethod,
  type SyncHubMode,
} from '../services/nativeBridge';

export interface SyncProps {
  syncMode: SyncHubMode;
  onSyncModeChange: (mode: SyncHubMode) => Promise<void>;
  relayUrl: string;
  onRelayUrlChange: (url: string) => void;
  relayStatus: RelayConnectionState;
  relayDetail?: string;
  receivedBoard: boolean;
  host: { url: string | null } | null;
  phoneRelayRunning: boolean;
  onStartHost: (address: string | null) => Promise<void>;
  onStartPhoneRelay: () => Promise<void>;
  onRelayConnect: (url: string) => void;
  onRelayDisconnect: () => Promise<void>;
  onOpenQrScanner: () => void;
  autoPreview: boolean;
  onAutoPreviewChange: (value: boolean) => void;
  // Phone Sync Mobile Auto-Move (Phone Mode ONLY — OFF by default)
  mobileAutoMoveEnabled: boolean;
  onMobileAutoMoveEnabledChange: (enabled: boolean) => void;
  mobileAutoMoveMethod: MobileAutoMoveMethod;
  onMobileAutoMoveMethodChange: (method: MobileAutoMoveMethod) => void;
  calibrationTick: number;
}

export function SyncPanel(props: SyncProps) {
  const {
    syncMode,
    onSyncModeChange,
    relayStatus,
    host,
    phoneRelayRunning,
    receivedBoard,
    autoPreview,
    onAutoPreviewChange,
    mobileAutoMoveEnabled,
    onMobileAutoMoveEnabledChange,
    mobileAutoMoveMethod,
    onMobileAutoMoveMethodChange,
    calibrationTick,
  } = props;

  const [adapters, setAdapters] = useState<[string, string][]>([]);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [accessibilityEnabled, setAccessibilityEnabled] = useState(false);
  const [boardCalibrated, setBoardCalibrated] = useState(false);

  const connected = relayStatus === 'connected';
  const pcActive = syncMode === 'pc-sync' && (relayStatus !== 'disconnected' || Boolean(host));
  const phoneActive = syncMode === 'phone-sync' && (phoneRelayRunning || relayStatus !== 'disconnected');
  const androidRuntime = isAndroidApp();
  const autoMoveArmed = syncMode === 'phone-sync' && mobileAutoMoveEnabled;

  async function run(action: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function refreshAdapters() {
    void run(async () => {
      const list = await invoke<[string, string][]>('interfaces');
      setAdapters(list);
      setAddress((prev) => (list.some(([, ip]) => ip === prev) ? prev : ''));
    });
  }

  function refreshAndroidStatus() {
    if (!androidRuntime) return;
    void checkAccessibilityEnabled().then(setAccessibilityEnabled).catch(() => undefined);
    void checkBoardCalibrated().then(setBoardCalibrated).catch(() => undefined);
  }

  useEffect(() => {
    if (windowsApp) refreshAdapters();
  }, []);

  useEffect(() => {
    if (syncMode === 'phone-sync') {
      refreshAndroidStatus();
    }
  }, [syncMode, calibrationTick]);

  const pcJoinForm = (
    <>
      <div className="input-row mt-8">
        <input
          className="text-input"
          value={props.relayUrl}
          aria-label="PC relay URL"
          onChange={(e) => props.onRelayUrlChange(e.target.value)}
          placeholder="ws://192.168.1.50:8765"
          spellCheck={false}
        />
        <button
          type="button"
          className="btn-secondary icon-only"
          onClick={props.onOpenQrScanner}
          aria-label="Scan PC QR code"
          title="Scan PC QR code"
        >
          <QrCode size={17} />
        </button>
      </div>
      <div className="button-row">
        <button
          type="button"
          className="btn-primary flex-1"
          onClick={() => props.onRelayConnect(props.relayUrl)}
        >
          Connect to PC
        </button>
      </div>
    </>
  );

  return (
    <section className="panel-card">
      <div className="panel-card__head">
        <h3>Connection &amp; Auto-Move Hub</h3>
        <span className={`status-chip is-${relayStatus}`}>
          <Wifi size={13} />
          {syncMode === 'standalone'
            ? 'Standalone'
            : connected
            ? receivedBoard
              ? syncMode === 'phone-sync'
                ? 'Phone Synced'
                : 'PC Synced'
              : 'Waiting for board'
            : relayStatus === 'connecting'
            ? 'Connecting'
            : relayStatus === 'reconnecting'
            ? 'Reconnecting'
            : 'Ready'}
        </span>
      </div>

      {/* 3-Mode Connection Hub Switcher */}
      <div className="segmented-control sync-hub-tabs" role="tablist" aria-label="Sync mode">
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'standalone'}
          className={`seg-btn ${syncMode === 'standalone' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('standalone'))}
        >
          <Hand size={13} /> Standalone
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'pc-sync'}
          className={`seg-btn ${syncMode === 'pc-sync' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('pc-sync'))}
        >
          <Laptop size={13} /> PC Sync
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={syncMode === 'phone-sync'}
          className={`seg-btn ${syncMode === 'phone-sync' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => void run(() => onSyncModeChange('phone-sync'))}
        >
          <Smartphone size={13} /> Phone Sync
        </button>
      </div>

      {/* ==================== MODE 1: STANDALONE ==================== */}
      {syncMode === 'standalone' && (
        <div className="sync-hub-pane mt-8">
          <p className="field-hint">
            100% offline manual play with zero external connections. Tap or drag moves directly on
            the board, use <strong>Smart One-Tap Move</strong> for blitz speed, or enable{' '}
            <strong>Auto-Apply My Move</strong> below for Opponent-Only Tap Mode.
          </p>
        </div>
      )}

      {/* ==================== MODE 2: PC EXTENSION SYNC (LAN WI-FI) ==================== */}
      {syncMode === 'pc-sync' && (
        <div className="sync-hub-pane mt-8">
          <div className="safety-strip is-safe">
            <ShieldCheck size={14} />
            <span>
              <strong>PC Zero-Automation:</strong> Strictly read-only mirror over LAN. Never moves
              your PC mouse or injects overlays.
            </span>
          </div>

          {pcActive ? (
            <>
              {host?.url && (
                <div className="pair-code mt-8">
                  <QRCodeSVG value={host.url} size={148} marginSize={4} />
                  <p className="field-hint">
                    Scan on Android inside Connection Hub → PC Sync. Keep this link private.
                  </p>
                  <code>{host.url}</code>
                </div>
              )}
              {connected && !receivedBoard && (
                <p className="field-hint mt-8">
                  Open one chess board tab on your PC and refresh it. See ? → Connect extension.
                </p>
              )}
              <div className="button-row mt-8">
                <button
                  type="button"
                  className="btn-danger flex-1"
                  disabled={busy}
                  onClick={() => void run(props.onRelayDisconnect)}
                >
                  {host ? 'Stop PC sync' : 'Disconnect'}
                </button>
              </div>
              {props.relayDetail && <p className="field-hint">{props.relayDetail}</p>}
            </>
          ) : windowsApp ? (
            <>
              <div className="input-row mt-8">
                <select
                  className="text-input"
                  aria-label="Share board over"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                >
                  <option value="">This PC only</option>
                  {adapters.map(([name, ip]) => (
                    <option value={ip} key={ip}>
                      {name} · {ip}
                    </option>
                  ))}
                </select>
                <button
                  className="btn-secondary icon-only"
                  type="button"
                  aria-label="Refresh network adapters"
                  disabled={busy}
                  onClick={refreshAdapters}
                >
                  <RefreshCw size={15} />
                </button>
              </div>
              <div className="button-row mt-8">
                <button
                  type="button"
                  className="btn-primary flex-1"
                  disabled={busy}
                  onClick={() => void run(() => props.onStartHost(address || null))}
                >
                  {address ? 'Start PC sync & show QR' : 'Start PC sync'}
                </button>
              </div>
              <p className="field-hint mt-8">
                Pick a trusted Wi-Fi, USB tethering or Bluetooth PAN adapter to pair your phone.
              </p>
              <details className="field-hint mt-8">
                <summary>Join another PC relay</summary>
                {pcJoinForm}
              </details>
            </>
          ) : (
            <>
              <p className="field-hint mt-8">
                Scan the QR code from RyanEngine on Windows or paste the complete private link.
                Your phone remembers it for automatic reconnects.
              </p>
              {pcJoinForm}
            </>
          )}

          <label className="toggle-row mt-8">
            <div>
              <strong>Auto-preview my reply</strong>
              <span>Move the piece on this app’s board only. Your PC browser stays read-only.</span>
            </div>
            <input
              type="checkbox"
              checked={autoPreview}
              onChange={(e) => onAutoPreviewChange(e.target.checked)}
            />
          </label>
        </div>
      )}

      {/* ==================== MODE 3: PHONE EXTENSION SYNC (ON-DEVICE LOCALHOST) ==================== */}
      {syncMode === 'phone-sync' && (
        <div className="sync-hub-pane mt-8">
          <div className={`safety-strip ${autoMoveArmed ? 'is-armed' : 'is-safe'}`}>
            {autoMoveArmed ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
            <span>
              <strong>{autoMoveArmed ? 'Auto-Move Armed' : 'Suggest Only'}</strong> ·{' '}
              {autoMoveArmed
                ? mobileAutoMoveMethod === 'browser-bridge'
                  ? 'Mobile Browser Bridge active (1-tap kill switch on Float)'
                  : 'Android Accessibility Tapper active (1-tap kill switch on Float)'
                : 'On-device localhost relay (127.0.0.1:8765) — zero PC needed'}
            </span>
          </div>

          <p className="field-hint mt-8">
            Runs an embedded WebSocket relay directly on this device (<code>ws://127.0.0.1:8765</code>
            ). Load the Aurora Link extension in <strong>Firefox for Android</strong>,{' '}
            <strong>Kiwi</strong>, or <strong>Mises Browser</strong> for zero-PC mobile auto-sync.
          </p>

          <div className="button-row mt-8">
            {phoneActive ? (
              <button
                type="button"
                className="btn-danger flex-1"
                disabled={busy}
                onClick={() => void run(props.onRelayDisconnect)}
              >
                Stop Phone Sync (127.0.0.1:8765)
              </button>
            ) : (
              <button
                type="button"
                className="btn-primary flex-1"
                disabled={busy}
                onClick={() => void run(props.onStartPhoneRelay)}
              >
                Start Phone Sync (127.0.0.1:8765)
              </button>
            )}
          </div>
          {props.relayDetail && phoneActive && <p className="field-hint">{props.relayDetail}</p>}

          {/* Optional Mobile Auto-Move (Phone Sync Mode ONLY — OFF by default) */}
          <div className="automove-box mt-12">
            <label className="toggle-row">
              <div>
                <strong>Mobile Auto-Move (Phone Only)</strong>
                <span>
                  Off by default. Executes moves with natural human pace delay and cancels if you
                  touch the board first.
                </span>
              </div>
              <input
                type="checkbox"
                checked={mobileAutoMoveEnabled}
                onChange={(e) => onMobileAutoMoveEnabledChange(e.target.checked)}
              />
            </label>

            {mobileAutoMoveEnabled && (
              <div className="automove-methods mt-8">
                <div className="segmented-control">
                  <button
                    type="button"
                    className={`seg-btn ${
                      mobileAutoMoveMethod === 'browser-bridge' ? 'is-active' : ''
                    }`}
                    onClick={() => onMobileAutoMoveMethodChange('browser-bridge')}
                  >
                    Browser Bridge
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${
                      mobileAutoMoveMethod === 'accessibility-tapper' ? 'is-active' : ''
                    }`}
                    onClick={() => onMobileAutoMoveMethodChange('accessibility-tapper')}
                  >
                    Accessibility Tapper
                  </button>
                </div>

                {mobileAutoMoveMethod === 'browser-bridge' ? (
                  <p className="field-hint mt-8">
                    <strong>Recommended for Web Chess:</strong> Sends chosen UCI moves over{' '}
                    <code>ws://127.0.0.1:8765</code> to the mobile browser extension, waits the{' '}
                    <code>timing.ts</code> human pace delay, then dispatches jittered pointer
                    events. Cancels immediately if you touch the board.
                  </p>
                ) : (
                  <div className="accessibility-setup mt-8">
                    <p className="field-hint">
                      <strong>For Native Android Chess Apps:</strong> Uses Android{' '}
                      <code>AccessibilityService</code> curved human drag gestures with sub-square
                      tap jitter after 2-corner calibration.
                    </p>
                    <div className="health-list mt-8">
                      <div className="health-row">
                        <span>Accessibility Service</span>
                        <strong className={accessibilityEnabled ? 'text-emerald' : 'text-amber'}>
                          {androidRuntime
                            ? accessibilityEnabled
                              ? 'Enabled'
                              : 'Not Enabled'
                            : 'Android Only'}
                        </strong>
                      </div>
                      <div className="health-row">
                        <span>2-Corner Board Calibration</span>
                        <strong className={boardCalibrated ? 'text-emerald' : 'text-amber'}>
                          {androidRuntime
                            ? boardCalibrated
                              ? 'Calibrated'
                              : 'Not Calibrated'
                            : 'Android Only'}
                        </strong>
                      </div>
                    </div>
                    <div className="button-row mt-8">
                      <button
                        type="button"
                        className="btn-secondary flex-1"
                        disabled={!androidRuntime}
                        onClick={() => {
                          void openAccessibilitySettings();
                          setTimeout(refreshAndroidStatus, 1500);
                        }}
                      >
                        Accessibility Settings
                      </button>
                      <button
                        type="button"
                        className="btn-primary flex-1"
                        disabled={!androidRuntime}
                        onClick={() => void startBoardCalibration()}
                      >
                        <Crosshair size={14} /> Calibrate Board
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {error && <p className="alert-box is-error mt-8">{error}</p>}
    </section>
  );
}
