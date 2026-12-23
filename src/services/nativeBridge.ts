import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Color, EloBracketId } from '../engine';

export type SyncHubMode = 'standalone' | 'pc-sync' | 'phone-sync';
export type MobileAutoMoveMethod = 'browser-bridge' | 'accessibility-tapper';

export interface FloatingOverlayPayload {
  fen: string;
  orientation: Color;
  myColor: Color;
  boardTheme: string;
  fast: boolean;
  gameOver: boolean;
  evalWhiteCp: number;
  evalWhiteMate: number | null;
  bestMoveSan: string;
  bestMoveFrom: string | null;
  bestMoveTo: string | null;
  replyFrom: string | null;
  replyTo: string | null;
  lastMoveFrom: string | null;
  lastMoveTo: string | null;
  maiaPct: number | null;
  paceMs: number;
  thinking: boolean;
  lowTimeMode: boolean;
  bracket: EloBracketId;
  syncActive: boolean;
  autoMoveArmed: boolean;
  safeBlundersEnabled: boolean;
  safeBlundersMade: number;
  safeBlunderBudget: 1 | 2;
  armedBlunder: boolean;
  blunderLabel: string;
  blunderHint: string;
  matchOutcome: 'normal' | 'close-loss' | 'full-loss';
  outcomeEnabled: boolean;
  resignCue: boolean;
  closeLossPhase: string;
  statusText: string;
}

export type NativeOverlayEvent =
  | { type: 'tap_move'; from: string; to: string }
  | { type: 'toggle_low_time' }
  | { type: 'toggle_bracket' }
  | { type: 'toggle_arm_blunder' }
  | { type: 'toggle_close_loss' }
  | { type: 'toggle_auto_move_kill' }
  | { type: 'expand_app' }
  | { type: 'close_float' }
  | { type: 'calibration_saved'; left: number; top: number; right: number; bottom: number };

export function isTauriApp(): boolean {
  return typeof window !== 'undefined' && isTauri();
}

export function isAndroidApp(): boolean {
  return typeof window !== 'undefined' && isTauri() && /Android/i.test(navigator.userAgent);
}

export async function checkOverlayPermission(): Promise<boolean> {
  if (!isTauriApp()) return true;
  return invoke<boolean>('check_overlay_permission');
}

export async function requestOverlayPermission(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('request_overlay_permission');
}

export async function enterFloatingMode(payload: FloatingOverlayPayload): Promise<boolean> {
  if (!isTauriApp()) return true;
  return invoke<boolean>('enter_floating_mode', {
    stateJson: JSON.stringify(payload),
  });
}

export async function exitFloatingMode(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('exit_floating_mode');
}

export async function updateFloatingState(payload: FloatingOverlayPayload): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('update_floating_state', {
    stateJson: JSON.stringify(payload),
  });
}

export async function startPhoneRelay(): Promise<string> {
  if (!isTauriApp()) {
    throw new Error('On-device Phone Relay requires the RyanEngine app.');
  }
  return invoke<string>('start_phone_relay');
}

export async function stopPhoneRelay(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('stop_phone_relay');
}

export async function checkAccessibilityEnabled(): Promise<boolean> {
  if (!isTauriApp()) return false;
  return invoke<boolean>('check_accessibility_enabled');
}

export async function openAccessibilitySettings(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('open_accessibility_settings');
}

export async function checkBoardCalibrated(): Promise<boolean> {
  if (!isTauriApp()) return false;
  return invoke<boolean>('check_board_calibrated');
}

export async function startBoardCalibration(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('start_board_calibration');
}

export async function executeAccessibilityMove(
  fromSq: string,
  toSq: string,
  orientation: Color,
  delayMs: number
): Promise<boolean> {
  if (!isTauriApp()) return false;
  return invoke<boolean>('execute_accessibility_move', {
    fromSq,
    toSq,
    orientation: orientation === 'b' ? 'black' : 'white',
    delayMs: Math.max(120, Math.min(15000, Math.round(delayMs))),
  });
}

export async function cancelAccessibilityMove(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('cancel_accessibility_move').catch(() => undefined);
}

export async function setMinimizeToTray(enabled: boolean): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('set_minimize_to_tray', { enabled }).catch(() => undefined);
}

export async function setTrayRelayStatus(status: string): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('set_tray_relay_status', { status }).catch(() => undefined);
}

export async function quitDesktopApp(): Promise<void> {
  if (!isTauriApp()) return;
  await invoke('quit_app').catch(() => undefined);
}

declare global {
  interface Window {
    __RYAN_NATIVE_EVENT__?: (rawJson: string) => void;
  }
}

const listeners = new Set<(event: NativeOverlayEvent) => void>();

export function subscribeNativeOverlayEvents(
  handler: (event: NativeOverlayEvent) => void
): () => void {
  listeners.add(handler);
  if (typeof window !== 'undefined' && !window.__RYAN_NATIVE_EVENT__) {
    window.__RYAN_NATIVE_EVENT__ = (rawJson: string) => {
      try {
        const parsed = JSON.parse(rawJson) as NativeOverlayEvent;
        if (!parsed || typeof parsed.type !== 'string') return;
        for (const fn of listeners) {
          fn(parsed);
        }
      } catch {
        // ignore malformed bridge message
      }
    };
  }
  return () => {
    listeners.delete(handler);
  };
}
