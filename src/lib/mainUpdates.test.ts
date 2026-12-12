import { expect, it, vi } from 'vitest';
import { compareWithMain } from './mainUpdates';

const build = '1'.repeat(40);
const tip = '2'.repeat(40);
const mainRef = (sha: string) => Response.json({ object: { sha } });

it('uses a single public ref request for a matching build', async () => {
  const request = vi.fn().mockResolvedValue(mainRef(build));
  expect(await compareWithMain(build, request)).toEqual({ kind: 'current' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(expect.stringContaining('/git/ref/heads/main'), expect.objectContaining({ credentials: 'omit' }));
});

it.each([['ahead', 'available'], ['behind', 'local-ahead'], ['diverged', 'diverged']] as const)(
  'recognizes %s using immutable commits', async (status, kind) => {
    const request = vi.fn().mockResolvedValueOnce(mainRef(tip))
      .mockResolvedValueOnce(Response.json({ status, ahead_by: 4 }));
    const result = await compareWithMain(build, request);
    expect(result).toEqual(kind === 'available' ? { kind, tip, commits: 4 } : { kind });
    expect(request.mock.calls[1][0]).toContain(`/compare/${build}...${tip}?`);
  },
);

it('handles a source archive and an unpublished local commit', async () => {
  const request = vi.fn();
  expect(await compareWithMain('nogit', request)).toEqual({ kind: 'unknown-build' });
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(mainRef(tip)).mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await compareWithMain(build, request)).toEqual({ kind: 'unknown-build' });
});

it('surfaces API and network failures without reporting a new version', async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(mainRef('invalid')).mockRejectedValueOnce(new TypeError('offline'));
  await expect(compareWithMain(build, request)).rejects.toThrow('request limit');
  await expect(compareWithMain(build, request)).rejects.toThrow('unreadable');
  await expect(compareWithMain(build, request)).rejects.toThrow('offline');
});
