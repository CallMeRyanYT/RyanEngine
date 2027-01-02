import type { RelayConnectionState } from './relayClient';

export type SyncHubMode = 'standalone' | 'pc' | 'phone-web' | 'phone-app';
export type PhoneAppSyncState = 'idle' | 'watching' | 'live';

export interface SyncStatusInput {
  syncMode: SyncHubMode;
  relayStatus: RelayConnectionState;
  receivedBoard: boolean;
  phoneRelayRunning: boolean;
  phoneAppState: PhoneAppSyncState;
  waitingForNewGame?: boolean;
  hostActive?: boolean;
}

export interface SyncStatusView {
  /** Compact pill / status bar label (mode-accurate, never mislabels phone modes as PC) */
  badgeLabel: string;
  /** Primary move-bar title when waiting for a board position */
  waitingTitle: string;
  /** Secondary move-bar detail when waiting for a board position */
  waitingDetail: string;
  /** Secondary move-bar detail when live synced and awaiting opponent */
  liveFollowDetail: string;
  /** Secondary move-bar detail on game over */
  gameOverDetail: string;
  /** Compact label for the Android native floating overlay */
  floatingWaitingStatus: string;
  /** Short tray / status strip description */
  trayStatus: string;
}

/**
 * Compute consistent, mode-accurate sync status strings across the top bar,
 * move suggestion bar, Sync Hub, and Android floating window.
 *
 * Guarantees that `phone-web` and `phone-app` modes NEVER display
 * `"Waiting for PC board"` or other PC-only strings.
 */
export function getSyncStatusView(input: SyncStatusInput): SyncStatusView {
  const {
    syncMode,
    relayStatus,
    receivedBoard,
    phoneRelayRunning,
    phoneAppState,
    waitingForNewGame = false,
    hostActive = false,
  } = input;

  if (syncMode === 'pc') {
    const live = relayStatus === 'connected' && receivedBoard;
    return {
      badgeLabel: live ? 'PC Sync · Live' : 'PC Sync · Waiting for PC...',
      waitingTitle: waitingForNewGame ? 'New game ready' : 'PC Sync · Waiting for PC...',
      waitingDetail: waitingForNewGame
        ? 'Start the next game in your PC browser'
        : 'Open a supported board on PC or tap Resync',
      liveFollowDetail: 'Following PC board',
      gameOverDetail: 'PC Sync stays connected',
      floatingWaitingStatus: live ? 'PC Sync · Live' : 'PC Sync · Waiting for PC...',
      trayStatus: hostActive
        ? live
          ? 'Relay Status: PC Sync Live'
          : 'Relay Status: PC Host Listening (8765)'
        : live
        ? 'Relay Status: PC Sync Live'
        : 'Relay Status: PC Sync Waiting...',
    };
  }

  if (syncMode === 'phone-web') {
    const live = relayStatus === 'connected' && receivedBoard;
    const listening = phoneRelayRunning || relayStatus !== 'disconnected';
    const label = live
      ? 'Phone Web · Live'
      : listening
      ? 'Phone Web · Listening (8765)'
      : 'Phone Web · Listening (8765)';
    return {
      badgeLabel: label,
      waitingTitle: waitingForNewGame ? 'New game ready' : 'Phone Web · Listening (8765)',
      waitingDetail: waitingForNewGame
        ? 'Start the next game in Firefox Android'
        : 'Open Chess.com in Firefox Android (add-on or userscript)',
      liveFollowDetail: 'Following Phone Web',
      gameOverDetail: 'Phone Web stays listening',
      floatingWaitingStatus: label,
      trayStatus: live
        ? 'Relay Status: Phone Web Live'
        : 'Relay Status: Phone Web Listening (8765)',
    };
  }

  if (syncMode === 'phone-app') {
    const live = phoneAppState === 'live' && receivedBoard;
    const watching = phoneAppState === 'watching' || (phoneAppState === 'live' && !receivedBoard);
    const label = live
      ? 'Phone App · Live'
      : watching
      ? 'Phone App · Watching Board'
      : 'Phone App · Tap Start Capture';
    return {
      badgeLabel: label,
      waitingTitle: waitingForNewGame ? 'New game ready' : label,
      waitingDetail: waitingForNewGame
        ? 'Start the next game in the Chess.com app'
        : watching
        ? 'Show the full Chess.com board or tap Set Board Box'
        : 'Open Phone App Sync and tap Start Capture',
      liveFollowDetail: 'Watching Chess.com app',
      gameOverDetail: 'Phone App Sync stays active',
      floatingWaitingStatus: label,
      trayStatus: live
        ? 'Relay Status: Phone App Live'
        : watching
        ? 'Relay Status: Phone App Watching Board'
        : 'Relay Status: Phone App Standby',
    };
  }

  return {
    badgeLabel: 'Standalone',
    waitingTitle: 'Your move',
    waitingDetail: 'Select a piece to move',
    liveFollowDetail: 'Select a piece to move',
    gameOverDetail: 'Start another game below',
    floatingWaitingStatus: 'Ready',
    trayStatus: 'Relay Status: Standby (Standalone)',
  };
}
