import { describe, expect, it } from 'vitest';
import { resolveContainerLimits } from './container-limits.js';

describe('resolveContainerLimits', () => {
  it('bounds pids, files, file size, core dumps and swap by default', () => {
    expect(resolveContainerLimits({ memoryLimit: 1024 })).toEqual({
      PidsLimit: 4096,
      MemorySwap: 1024,
      Ulimits: [
        { Name: 'core', Soft: 0, Hard: 0 },
        { Name: 'nofile', Soft: 65536, Hard: 65536 },
        { Name: 'fsize', Soft: 4096 * 1024 * 1024, Hard: 4096 * 1024 * 1024 },
      ],
    });
  });

  it('honours overrides, and 0 switches a limit off', () => {
    const l = resolveContainerLimits({ pidsLimit: 0, fsizeLimitMb: 0, nofileLimit: 1024, diskQuota: ' 10g ' });
    expect(l.PidsLimit).toBeUndefined();
    expect(l.Ulimits).toEqual([
      { Name: 'core', Soft: 0, Hard: 0 },
      { Name: 'nofile', Soft: 1024, Hard: 1024 },
    ]);
    expect(l.StorageOpt).toEqual({ size: '10G' });
  });

  it('keeps the default when a value did not parse, rather than dropping the limit', () => {
    expect(resolveContainerLimits({ pidsLimit: NaN }).PidsLimit).toBe(4096);
  });

  it('ignores a malformed disk quota — Docker would reject the create', () => {
    expect(resolveContainerLimits({ diskQuota: 'lots' }).StorageOpt).toBeUndefined();
  });
});
