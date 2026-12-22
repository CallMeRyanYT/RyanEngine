import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserDownloadUrl,
  checkAppUpdate,
  checkLatest,
  compareVersions,
  downloadUpdate,
  formatUpdateError,
  installedVersion,
  PRIVATE_REPO_HINT,
  selectReleaseAsset,
  verifySha256Hex,
  type GitHubReleaseAssetMeta,
} from '../updates';

describe('Release checks & 1-Click Auto-Updater', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('compares SemVer numeric components including two-part tags', () => {
    expect(compareVersions('v1.10.0', '1.2.0')).toBeGreaterThan(0);
    expect(compareVersions('v1.4.5', '1.4.4')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('v1.2.0', '1.2.1')).toBeLessThan(0);
    expect(() => compareVersions('failed', '1.2.0')).toThrow();
  });

  it('selects the right Windows .exe or Android arm64/universal .apk asset automatically', () => {
    const assets: GitHubReleaseAssetMeta[] = [
      { id: 10, name: 'RyanEngine-Extension.zip', size: 8243, digest: null },
      { id: 20, name: 'RyanEngine_1.4.5_x64-setup.exe', size: 72115000, digest: 'sha256:' + 'a'.repeat(64) },
      { id: 30, name: 'RyanEngine-1.4.5-arm64.apk', size: 82940000, digest: 'sha256:' + 'b'.repeat(64) },
      { id: 40, name: 'RyanEngine-1.4.5-universal.apk', size: 321990000, digest: 'sha256:' + 'c'.repeat(64) },
    ];

    // Windows picks NSIS -setup.exe
    expect(selectReleaseAsset(assets, false, false)?.id).toBe(20);
    // Android ARM64 prefers signed arm64.apk
    expect(selectReleaseAsset(assets, true, true)?.id).toBe(30);
    // Android non-ARM64 picks universal.apk
    expect(selectReleaseAsset(assets, true, false)?.id).toBe(40);
    // Android ARM64 falls back to universal.apk when arm64 is absent
    expect(selectReleaseAsset([assets[0], assets[3]], true, true)?.id).toBe(40);
  });

  it('verifies SHA-256 digests strictly and rejects mismatches', () => {
    const good = 'e93c5a2f03638ffec6b9fdfd234baaefaa2b13cdc813c1377f0b3381cec5526b';
    const bad = '0000000000000000000000000000000000000000000000000000000000000000';
    expect(verifySha256Hex(good, `sha256:${good}`)).toBe(true);
    expect(verifySha256Hex(good.toUpperCase(), `sha256:${good}`)).toBe(true);
    expect(verifySha256Hex(bad, `sha256:${good}`)).toBe(false);
    expect(verifySha256Hex('not-hex', `sha256:${good}`)).toBe(false);
    expect(verifySha256Hex(good, null)).toBe(true);
  });

  it('formats private-repo 401/404 errors clearly when no token is saved', () => {
    expect(formatUpdateError(new Error('PRIVATE_REPO_AUTH_REQUIRED: ...'), false)).toBe(
      PRIVATE_REPO_HINT
    );
    expect(formatUpdateError(new Error('GitHub returned 404'), false)).toBe(PRIVATE_REPO_HINT);
    expect(formatUpdateError(new Error('GitHub returned 401'), false)).toBe(PRIVATE_REPO_HINT);
  });

  it('targets the exact checked tag and the matching file, without any token', () => {
    const prefix = 'https://github.com/CallMeRyanYT/RyanEngine/releases/download/v1.4.0/';
    expect(browserDownloadUrl('v1.4.0', false)).toBe(prefix + 'RyanEngine_1.4.0_x64-setup.exe');
    expect(browserDownloadUrl('v1.4.0', true)).toBe(prefix + 'RyanEngine-1.4.0-universal.apk');
    for (const bad of ['v1.4/path', 'v1.4.0?url=test', 'v1.4.0#', 'v1.4..', 'https://example.org']) {
      expect(() => browserDownloadUrl(bad, true)).toThrow();
    }
  });

  it('refuses current, older or invalid releases and opens only a newer asset', async () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    for (const tag of [installedVersion, 'v1.0', 'v1.0.1/other']) {
      await expect(downloadUpdate(tag)).rejects.toThrow();
    }
    expect(open).not.toHaveBeenCalled();
    await expect(downloadUpdate('v99.0.0')).resolves.toBe('browser');
    expect(open).toHaveBeenCalledWith(
      browserDownloadUrl('v99.0.0', false),
      '_blank',
      'noopener,noreferrer'
    );
  });

  it('uses the connected PC for private releases without sending credentials', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(await checkLatest(true, async () => 'v1.2.0', '')).toBe('v1.2.0');
    expect(request).not.toHaveBeenCalled();
    await expect(checkLatest(true, async () => null, '')).rejects.toThrow('PC');
  });

  it('reports inaccessible private releases (401/404) and sends Bearer token when provided', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({
          tag_name: 'v9.0.0',
          body: 'New release notes',
          assets: [
            {
              id: 777,
              name: 'RyanEngine_9.0.0_x64-setup.exe',
              size: 72000000,
              digest: 'sha256:' + 'f'.repeat(64),
            },
          ],
        })
      );
    vi.stubGlobal('fetch', request);

    await expect(checkAppUpdate('')).rejects.toThrow(PRIVATE_REPO_HINT);
    await expect(checkAppUpdate('')).rejects.toThrow(PRIVATE_REPO_HINT);

    const info = await checkAppUpdate('  test-token\r\n');
    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('v9.0.0');
    expect(info.assetId).toBe(777);
    expect(info.assetName).toBe('RyanEngine_9.0.0_x64-setup.exe');
    expect(request).toHaveBeenLastCalledWith(
      'https://api.github.com/repos/CallMeRyanYT/RyanEngine/releases/latest',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'RyanEngine-Updater',
        }),
        redirect: 'error',
      })
    );
  });

  it('retries only latest 404 and picks the newest non-draft release by publication time', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ message: 'Not Found' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json([
        { tag_name: 'v6.0', draft: true, published_at: '2026-05-01' },
        { tag_name: 'v4.0', draft: false, published_at: '2026-03-01' },
        { tag_name: 'v5.0', draft: false, published_at: '2026-04-01' },
      ]));
    vi.stubGlobal('fetch', request);
    expect((await checkAppUpdate(' current ')).latestVersion).toBe('v5.0');
    expect(request).toHaveBeenLastCalledWith(
      'https://api.github.com/repos/CallMeRyanYT/RyanEngine/releases?per_page=5',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer current' }) })
    );
  });

  it.each([401, 403, 404])('preserves GitHub HTTP %i and the JSON message', async (status) => {
    const request = vi.fn().mockImplementation(async () =>
      Response.json({ message: 'Access denied' }, { status }));
    vi.stubGlobal('fetch', request);
    const error = await checkAppUpdate('sample').catch((err) => formatUpdateError(err, true));
    expect(error).toBe(`GitHub HTTP ${status} · CallMeRyanYT/RyanEngine · Access denied`);
    expect(request).toHaveBeenCalledTimes(status === 404 ? 2 : 1);
  });
});
