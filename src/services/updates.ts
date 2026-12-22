import { invoke, isTauri } from '@tauri-apps/api/core';
import { version } from '../../package.json';

export const installedVersion = version;
export const windowsApp = typeof window !== 'undefined' && isTauri() && /Windows/i.test(navigator.userAgent);
const repo = 'CallMeRyanYT/RyanEngine';

export async function openReleases() {
  if (isTauri()) await invoke('open_releases');
  else window.open(`https://github.com/${repo}/releases/latest`, '_blank', 'noopener,noreferrer');
}

export const androidDevice = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

export function browserDownloadUrl(tag: string, android: boolean) {
  if (!/^v?\d+\.\d+(?:\.\d+)?$/.test(tag) || tag.length > 48) {
    throw new Error('Invalid update version.');
  }
  const version = tag.replace(/^v/, '');
  const file = android ? `RyanEngine-${version}-universal.apk` : `RyanEngine_${version}_x64-setup.exe`;
  return `https://github.com/${repo}/releases/download/${tag}/${file}`;
}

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

export function compareVersions(tag: string, installed: string): number {
  function parts(value: string) {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(value);
    if (!match) throw new Error('GitHub returned an unrecognized release tag.');
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  }
  const latest = parts(tag);
  const current = parts(installed);
  return latest[0] - current[0] || latest[1] - current[1] || latest[2] - current[2];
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const result = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (result.status === 401 || result.status === 404 || result.status === 403) {
      throw new Error('Private release. Pair with your PC, use a read-only token, or open GitHub while signed in.');
    }
    if (!result.ok) throw new Error(`GitHub returned ${result.status}. Try again later.`);
    const { tag_name } = await result.json();
    if (typeof tag_name !== 'string') throw new Error('No release tag found.');
    return tag_name;
  } finally {
    clearTimeout(timer);
  }
}
