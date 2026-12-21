import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkLatest, compareVersions } from '../updates';

describe('Release checks', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('compares numeric components including older two-part tags', () => {
    expect(compareVersions('v1.10.0', '1.2.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('v1.2.0', '1.2.1')).toBeLessThan(0);
    expect(() => compareVersions('failed', '1.2.0')).toThrow();
  });

  it('uses the connected PC for private releases without sending credentials', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(await checkLatest(true, async () => 'v1.2.0', '')).toBe('v1.2.0');
    expect(request).not.toHaveBeenCalled();
    await expect(checkLatest(true, async () => null, '')).rejects.toThrow('PC');
  });

  it('reports inaccessible private releases and only sends an explicit token to GitHub', async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ tag_name: 'v2.0.0' }));
    vi.stubGlobal('fetch', request);
    await expect(checkLatest(false, async () => null, '')).rejects.toThrow('Private');
    expect(await checkLatest(true, async () => null, 'test-value')).toBe('v2.0.0');
    expect(request).toHaveBeenLastCalledWith('https://api.github.com/repos/CallMeRyanYT/RyanEngine/releases/latest',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-value' }, redirect: 'error' }));
  });
});
