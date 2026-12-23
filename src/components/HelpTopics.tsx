import { useState } from 'react';
import { Search } from 'lucide-react';

const topics = [
  ['Updates', 'How do I install the latest version?', 'Open Settings → Engine & Sync → App Updates. Press Check Now, then Update to the version shown. Accept the system installer prompt. If you run an older version with no update button, open GitHub, sign in, and download the installer from Releases.'],
  ['Updates', 'What do 401, 403 and 404 mean?', '401 usually means the token is invalid, expired or revoked. Paste a fresh token without quotes or the word Bearer. For 403, read the message and check Contents read access, account restrictions and rate limits. For 404, open CallMeRyanYT/RyanEngine in the same GitHub account. Private repositories can appear missing. The app also checks the five most recent releases if Latest is missing.'],
  ['Updates', 'Connected, but there is no Update button', 'Compare the installed version with Connected · Latest. Matching versions need no update. If a newer version appears without an installer, open GitHub and check for a compatible file. A token is only for accessing releases. It does not pair devices.'],
  ['Updates', 'Which download do I need? How do I install an APK?', 'Windows uses the x64 setup EXE. Most recent Android phones use ARM64. Choose universal if unsure. Open the APK in Downloads. If asked, allow installs only for the trusted app opening it, then turn that permission off afterward. To update, install over the existing app.'],
  ['Updates', 'Download stalled, checksum failed or App not installed', 'Check free space, internet access and the device clock. Retry Check Now. Discard any file that fails verification. On Android try universal and check that the version is newer. A build from another signing key cannot update this installation. Back up games before considering removal, which erases local data.'],
  ['Sync', 'Waiting for board or the extension cannot connect', 'Start PC Sync on Windows before refreshing a single supported analysis board. Check the extension is enabled and has permission for the site. Close duplicate board tabs. If the port is busy, stop any other relay, including an older app in the tray. Restart sync and refresh the tab.'],
  ['Sync', 'QR code missing, camera blocked or pairing fails', 'This PC only does not share a QR code. On Windows select a private network adapter, then Start PC sync & show QR. On Android choose PC Sync. Allow camera access or paste the complete pairing link. Keep it private. Restarting the PC relay requires a fresh link.'],
  ['Sync', 'Wi-Fi, USB or Bluetooth keeps disconnecting', 'Both devices need a shared network. Avoid isolated guest Wi-Fi. For USB enable tethering with a data cable. For Bluetooth enable tethering and join the phone’s network from Windows. Refresh network adapters and select the new address. Allow RyanEngine on trusted private networks only.'],
  ['Sync', 'The board is wrong, arrows vanished or replies jump back', 'PC Sync mirrors the browser. The app keeps square highlights and hides arrows during sync. Auto-preview my reply only moves the local preview. A new browser position replaces it. Close extra tabs, refresh the correct one and check Settings → Telemetry → Sync Debug.'],
  ['Sync', 'Phone Sync or PC Sync? How do I stop automatic moves?', 'PC Sync mirrors a computer. Phone Sync uses a local relay on the phone and requires a compatible browser extension for board data. Start Phone Sync, then refresh the practice board. Leave Mobile Auto-Move off for suggestions. If armed, use the Float stop control or disable it in Settings. Only use engine help where permitted.'],
  ['Sync', 'Android taps land on the wrong square', 'Turn Mobile Auto-Move off first. Browser Bridge requires a connected phone extension. Accessibility Tapper needs the Android service and two-corner calibration. Recalibrate after rotating, zooming or resizing. Disable the service in Android settings when no longer needed.'],
  ['Play', 'New game, Undo or manual input seems blocked', 'Choose Standalone for manual control. New game resets this board and clears pending moves. In sync it waits for a new browser position. Undo is available only with local move history. To replay the same position manually, disconnect first.'],
  ['Play', 'Why is there no suggestion or why is the side wrong?', 'Check the selected color and whose turn it is. Enter the opponent’s move on the local board. In sync, check the browser position. Checkmate and draws end analysis. Use New game or load a legal position to continue.'],
  ['Play', 'What do the ring, ghost piece and Low Time do?', 'The ring suggests a thinking pace. You can move before it finishes. Low Time favors quick practical replies and promotes to a queen automatically. For a different promotion, turn off Low Time and Auto-Queen. The reply arrow and ghost piece have separate display toggles in Settings.'],
  ['Play', 'How do Smart One-Tap and Auto-Apply differ?', 'Smart One-Tap helps enter a move quickly. Drag the exact piece when more than one move fits. Auto-Apply My Move plays your suggested move on the Standalone board, so you only enter the opponent’s moves. Turn it off to choose your own moves.'],
  ['Engine', 'Which Elo, engine and Maia model should I pick?', 'Start with your Elo bracket and Human-Weighted for Maia choices checked by Stockfish. Pure Maia follows model probabilities. Max Stockfish skips Maia. Under Maia-2 Model tap Normal or Rapid. Both are included offline. Rapid selects a different model. Low Time controls speed.'],
  ['Engine', 'How do I change the match outcome?', 'Choose Human-Weighted. Tap Normal in the top bar to cycle through Close Loss, Full Loss and Normal. Orange means competitive play with gradual slips. Red means a natural opening followed by Giving Edge and Trading Down. FL ON in the compact toolbar means Full Loss. Tap it once to turn off. Safe to Resign is a cue only. Outcomes are never guaranteed. Auto-reset starts a new game in Normal by default.'],
  ['Engine', 'What does Human Mate Vision do?', 'In Settings → Engine & Sync, Auto uses two moves below 1000 Elo and three at 1000+. Choose a fixed horizon or turn it off for full engine defense. After move 10, Close Loss limits active vision to two moves. Telemetry shows the last decision. Max Stockfish and Full Loss use their own rules.'],
  ['Engine', 'Safe Blunders or slider changes seem ignored', 'In Human-Weighted, turn on Safe Blunders and choose 1 or 2 per batch. Tap Blunders or B on the floating board at any point. Armed keeps looking until the batch fills. Ready means a move was found. Only playing that move counts, including confirmation from a synced board. Tap while armed to disarm. At 2/2 or 1/1, tap once for Again? and once more to refill and arm. Low Time and either loss mode pause the search. If a move would be unsafe, the engine waits. See Telemetry → Blunder Gate for the reason. Minimum probability filters rare moves, the centipawn limit controls evaluation loss, and temperature changes variety. Use Reset defaults to restore the bracket.'],
  ['Engine', 'Stuck thinking, Maia unavailable or slow performance', 'Check Offline Worker & Model Status. Tap the model again to retry and wait for Ready offline. If a custom file fails, select a bundled model. Close memory-heavy apps and restart RyanEngine. For persistent issues check Telemetry → Model Load Diagnostics and record the error.'],
  ['Tools', 'Float disappeared or Windows stays open after closing', 'On Android allow RyanEngine to display over other apps, return and tap Float again. Tap the bubble to restore the board. Check battery restrictions if it disappears in the background. On Windows look in the system tray. Turn off Minimize to Tray on Close if you prefer to exit.'],
  ['Tools', 'How do I load a position or fix invalid FEN?', 'Choose Standalone → Settings → Board Editor. Place one king per side, set the turn and correct castling rights, or paste a complete FEN under Current FEN. Press Edit / Apply FEN. Check all eight ranks, en passant and move counters if rejected. Reset restores the starting position.'],
  ['Tools', 'How do I save a game or report a problem?', 'Before New game, open Settings → Telemetry. Export PGN for replay and JSON for move diagnostics. Copy FEN in Board Editor to save a single position. Include the app version, device, mode, steps and error when reporting an issue. Remove tokens, pairing links and private details.'],
] as const;

export function HelpTopics({ onToken, initialQuery }: { onToken: () => void; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = topics.filter(topic => words.every(word => topic.join(' ').toLowerCase().includes(word)));
  return <>
    <label className="guide-search">
      <Search size={16} />
      <input type="search" aria-label="Search help" placeholder="Search 403, QR, Maia, Float…" value={query}
        onChange={e => setQuery(e.target.value)} />
    </label>
    {query && <button className="link-btn" type="button" onClick={() => setQuery('')}>Show all topics</button>}
    <p className="modal-hint" role="status">{matches.length ? `${matches.length} topics` : 'No match. Try one word or an error number.'}</p>
    {matches.map(([category, title, answer]) => (
      <details className="guide-answer" key={title}>
        <summary><small>{category}</small>{title}</summary>
        <p>{answer}</p>
        {category === 'Updates' && <button type="button" className="link-btn" onClick={onToken}>GitHub token instructions</button>}
      </details>
    ))}
  </>;
}
