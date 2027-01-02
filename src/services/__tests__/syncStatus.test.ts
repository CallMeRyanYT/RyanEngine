import { describe, expect, it } from 'vitest';
import { getSyncStatusView, type PhoneAppSyncState } from '../syncStatus';
import type { RelayConnectionState } from '../relayClient';

describe('getSyncStatusView — mode-accurate status & move bar strings', () => {
  it('shows accurate PC Sync waiting and live labels', () => {
    const waiting = getSyncStatusView({
      syncMode: 'pc',
      relayStatus: 'connecting',
      receivedBoard: false,
      phoneRelayRunning: false,
      phoneAppState: 'idle',
    });
    expect(waiting.badgeLabel).toBe('PC Sync · Waiting for PC...');
    expect(waiting.waitingTitle).toBe('PC Sync · Waiting for PC...');

    const live = getSyncStatusView({
      syncMode: 'pc',
      relayStatus: 'connected',
      receivedBoard: true,
      phoneRelayRunning: false,
      phoneAppState: 'idle',
    });
    expect(live.badgeLabel).toBe('PC Sync · Live');
  });

  it('NEVER displays "Waiting for PC board" in phone-web mode across any state', () => {
    const relayStates: RelayConnectionState[] = [
      'disconnected',
      'connecting',
      'connected',
      'reconnecting',
    ];
    for (const relayStatus of relayStates) {
      for (const receivedBoard of [false, true]) {
        for (const waitingForNewGame of [false, true]) {
          const view = getSyncStatusView({
            syncMode: 'phone-web',
            relayStatus,
            receivedBoard,
            phoneRelayRunning: true,
            phoneAppState: 'idle',
            waitingForNewGame,
          });
          const allText = [
            view.badgeLabel,
            view.waitingTitle,
            view.waitingDetail,
            view.liveFollowDetail,
            view.gameOverDetail,
            view.floatingWaitingStatus,
            view.trayStatus,
          ].join(' | ');
          expect(allText).not.toMatch(/Waiting for PC/i);
          expect(allText).not.toMatch(/PC board/i);
        }
      }
    }

    const listening = getSyncStatusView({
      syncMode: 'phone-web',
      relayStatus: 'connected',
      receivedBoard: false,
      phoneRelayRunning: true,
      phoneAppState: 'idle',
    });
    expect(listening.badgeLabel).toBe('Phone Web · Listening (8765)');
    expect(listening.waitingTitle).toBe('Phone Web · Listening (8765)');

    const live = getSyncStatusView({
      syncMode: 'phone-web',
      relayStatus: 'connected',
      receivedBoard: true,
      phoneRelayRunning: true,
      phoneAppState: 'idle',
    });
    expect(live.badgeLabel).toBe('Phone Web · Live');
  });

  it('NEVER displays "Waiting for PC board" in phone-app mode and matches exact lifecycle states', () => {
    const appStates: PhoneAppSyncState[] = ['idle', 'watching', 'live'];
    for (const phoneAppState of appStates) {
      for (const receivedBoard of [false, true]) {
        const view = getSyncStatusView({
          syncMode: 'phone-app',
          relayStatus: 'disconnected',
          receivedBoard,
          phoneRelayRunning: false,
          phoneAppState,
        });
        const allText = [
          view.badgeLabel,
          view.waitingTitle,
          view.waitingDetail,
          view.liveFollowDetail,
          view.gameOverDetail,
          view.floatingWaitingStatus,
          view.trayStatus,
        ].join(' | ');
        expect(allText).not.toMatch(/Waiting for PC/i);
        expect(allText).not.toMatch(/PC board/i);
      }
    }

    const idle = getSyncStatusView({
      syncMode: 'phone-app',
      relayStatus: 'disconnected',
      receivedBoard: false,
      phoneRelayRunning: false,
      phoneAppState: 'idle',
    });
    expect(idle.badgeLabel).toBe('Phone App · Tap Start Capture');
    expect(idle.waitingTitle).toBe('Phone App · Tap Start Capture');

    const watching = getSyncStatusView({
      syncMode: 'phone-app',
      relayStatus: 'disconnected',
      receivedBoard: false,
      phoneRelayRunning: false,
      phoneAppState: 'watching',
    });
    expect(watching.badgeLabel).toBe('Phone App · Watching Board');
    expect(watching.waitingTitle).toBe('Phone App · Watching Board');

    const live = getSyncStatusView({
      syncMode: 'phone-app',
      relayStatus: 'disconnected',
      receivedBoard: true,
      phoneRelayRunning: false,
      phoneAppState: 'live',
    });
    expect(live.badgeLabel).toBe('Phone App · Live');
  });
});
