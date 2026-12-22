import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { version } from '../../package.json';

export const installedVersion = version;
export const windowsApp =
  typeof window !== 'undefined' && isTauri() && /Windows/i.test(navigator.userAgent);
export const androidDevice =
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

const REPO = 'CallMeRyanYT/RyanEngine';
export const UPDATE_TOKEN_KEY = 'ryanengine_update_token_v1';
export const UPDATE_AUTOCHECK_KEY = 'ryanengine_update_autocheck_v1';
export const UPDATE_SILENT_WIN_KEY = 'ryanengine_update_silent_win_v1';
export const UPDATE_LAST_CHECKED_KEY = 'ryanengine_update_last_checked_v1';

export interface GitHubReleaseAssetMeta {
  id: number;
  name: string;
  size: number;
  digest?: string | null;
}

export interface AppUpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseNotes: string;
  assetId: number | null;
  assetName: string | null;
  assetSize: number | null;
  expectedSha256: string | null;
}

export interface UpdateProgressEvent {
  downloaded: number;
  total: number;
  percent: number;
  phase: 'downloading' | 'verifying' | 'installing';
}

export const PRIVATE_REPO_HINT =
  'Private repo detected — paste your read-only GitHub token in Settings -> App Updates.';

export async function openReleases() {
  if (isTauri()) await invoke('open_releases');
  else window.open(`https://github.com/${REPO}/releases/latest`, '_blank', 'noopener,noreferrer');
}

export function browserDownloadUrl(tag: string, android: boolean) {
  if (!/^v?\d+\.\d+(?:\.\d+)?$/.test(tag) || tag.length > 48) {
    throw new Error('Invalid update version.');
  }
  const ver = tag.replace(/^v/, '');
  const file = android ? `RyanEngine-${ver}-universal.apk` : `RyanEngine_${ver}_x64-setup.exe`;
  return `https://github.com/${REPO}/releases/download/${tag}/${file}`;
}

export function compareVersions(tag: string, installed: string): number {
  function parts(value: string) {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(value.trim());
    if (!match) throw new Error('GitHub returned an unrecognized release tag.');
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  }
  const latest = parts(tag);
  const current = parts(installed);
  return latest[0] - current[0] || latest[1] - current[1] || latest[2] - current[2];
}

export function selectReleaseAsset(
  assets: readonly GitHubReleaseAssetMeta[],
  android: boolean,
  arm64: boolean
): GitHubReleaseAssetMeta | null {
  if (android) {
    const apks = assets.filter((a) => a.name.toLowerCase().endsWith('.apk'));
    if (arm64) {
      const arm = apks.find((a) => a.name.toLowerCase().includes('arm64'));
      if (arm) return arm;
    }
    const univ = apks.find((a) => a.name.toLowerCase().includes('universal'));
    if (univ) return univ;
    return apks[0] ?? null;
  }

  const exes = assets.filter((a) => a.name.toLowerCase().endsWith('.exe'));
  const nsis = exes.find((a) => a.name.toLowerCase().endsWith('-setup.exe'));
  return nsis ?? exes[0] ?? null;
}

export function verifySha256Hex(actualHex: string, expectedDigest: string | null | undefined): boolean {
  if (!expectedDigest) return true;
  const cleanExpected = expectedDigest.trim().replace(/^sha256:/i, '').toLowerCase();
  const cleanActual = actualHex.trim().replace(/^sha256:/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanExpected) || !/^[0-9a-f]{64}$/.test(cleanActual)) {
    return false;
  }
  return cleanActual === cleanExpected;
}

export function formatUpdateError(err: unknown, hasToken: boolean): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown update error');
  if (
    raw.includes('PRIVATE_REPO_AUTH_REQUIRED') ||
    (!hasToken && /\b(401|403|404)\b|Private/i.test(raw))
  ) {
    return PRIVATE_REPO_HINT;
  }
  if (err instanceof TypeError || (err instanceof Error && err.name === 'AbortError')) {
    return 'Could not reach GitHub. Check your internet connection.';
  }
  return raw;
}

export function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function loadSavedUpdateToken(): string {
  try {
    return localStorage.getItem(UPDATE_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveUpdateToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) localStorage.setItem(UPDATE_TOKEN_KEY, trimmed);
    else localStorage.removeItem(UPDATE_TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadAutoCheckEnabled(): boolean {
  try {
    const v = localStorage.getItem(UPDATE_AUTOCHECK_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

export function saveAutoCheckEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(UPDATE_AUTOCHECK_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
}

export function loadSilentInstallWindows(): boolean {
  try {
    const v = localStorage.getItem(UPDATE_SILENT_WIN_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

export function saveSilentInstallWindows(enabled: boolean): void {
  try {
    localStorage.setItem(UPDATE_SILENT_WIN_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
}

export function loadLastCheckedAt(): number | null {
  try {
    const raw = localStorage.getItem(UPDATE_LAST_CHECKED_KEY);
    if (!raw) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

export function saveLastCheckedAt(ts: number): void {
  try {
    localStorage.setItem(UPDATE_LAST_CHECKED_KEY, String(ts));
  } catch {
    // ignore
  }
}

/**
 * Unified 1-Click Auto-Updater check:
 * - Inside Tauri (Windows `.exe` & Android `.apk`), calls native Rust `check_app_update`
 *   using `reqwest` (`rustls-tls`) + optional user/build-time token.
 * - Outside Tauri (browser preview / tests), queries GitHub REST API directly.
 */
export async function checkAppUpdate(githubToken?: string): Promise<AppUpdateInfo> {
  const token = githubToken?.trim() || '';

  if (isTauri()) {
    return invoke<AppUpdateInfo>('check_app_update', {
      githubToken: token || null,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new Error(
        token
          ? 'GitHub rejected the token (401/403/404). Verify read-only Contents access to RyanEngine.'
          : PRIVATE_REPO_HINT
      );
    }
    if (!res.ok) {
      throw new Error(`GitHub returned HTTP ${res.status}. Try again later.`);
    }
    const data = (await res.json()) as {
      tag_name?: string;
      body?: string;
      assets?: GitHubReleaseAssetMeta[];
    };
    if (typeof data.tag_name !== 'string') {
      throw new Error('No release tag found.');
    }
    const hasUpdate = compareVersions(data.tag_name, installedVersion) > 0;
    const isArm64 = /arm64|aarch64/i.test(navigator.userAgent);
    const asset = selectReleaseAsset(data.assets ?? [], androidDevice, isArm64);
    return {
      hasUpdate,
      currentVersion: installedVersion,
      latestVersion: data.tag_name,
      releaseNotes: data.body ?? '',
      assetId: asset?.id ?? null,
      assetName: asset?.name ?? null,
      assetSize: asset?.size ?? null,
      expectedSha256: asset?.digest ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function listenUpdateProgress(
  onProgress: (ev: UpdateProgressEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => undefined;
  return listen<UpdateProgressEvent>('update-download-progress', (event) => {
    onProgress(event.payload);
  });
}

export async function downloadAndInstallUpdate(
  info: AppUpdateInfo,
  options: {
    githubToken?: string;
    silentInstall?: boolean;
    onProgress?: (ev: UpdateProgressEvent) => void;
  } = {}
): Promise<string> {
  if (!info.hasUpdate || compareVersions(info.latestVersion, installedVersion) <= 0) {
    throw new Error('No newer release available.');
  }

  if (!isTauri()) {
    const url = browserDownloadUrl(info.latestVersion, androidDevice);
    window.open(url, '_blank', 'noopener,noreferrer');
    return 'BROWSER_FALLBACK';
  }

  if (!info.assetId || !info.assetName) {
    throw new Error('No compatible installer asset found in this GitHub release.');
  }

  const unlisten = options.onProgress ? await listenUpdateProgress(options.onProgress) : null;
  try {
    return await invoke<string>('download_and_install_update', {
      assetId: info.assetId,
      assetName: info.assetName,
      expectedSha256: info.expectedSha256,
      githubToken: options.githubToken?.trim() || null,
      silentInstall: options.silentInstall ?? true,
    });
  } finally {
    unlisten?.();
  }
}

// Legacy compatibility exports (retained for existing helpers & tests)
export async function downloadUpdate(tag: string, browser = false) {
  if (compareVersions(tag, installedVersion) <= 0) throw new Error('No newer release available.');
  const url = browserDownloadUrl(tag, androidDevice);
  if (windowsApp && !browser) {
    await invoke('download_installer', { tag });
    return 'saved';
  }
  if (isTauri()) await invoke('open_update', { tag });
  else window.open(url, '_blank', 'noopener,noreferrer');
  return 'browser';
}

export function showInstaller(tag: string) {
  return invoke<void>('show_installer', { tag });
}

export async function checkLatest(
  connected: boolean,
  viaRelay: () => Promise<string | null>,
  token: string
): Promise<string> {
  if (!token) {
    if (windowsApp) return invoke<string>('latest_version');
    if (connected) {
      const tag = await viaRelay();
      if (tag) return tag;
      throw new Error('The PC could not check GitHub. Check GitHub CLI sign-in on Windows.');
    }
  }
  const info = await checkAppUpdate(token);
  return info.latestVersion;
}
