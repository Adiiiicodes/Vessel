import { describe, expect, it, vi } from 'vitest';
import { ContainerRemovalPendingError, confirmContainerRemoval } from './confirm-container-removal.js';

const dockerError = (statusCode: number, message: string): Error => Object.assign(new Error(message), { statusCode });
const IN_PROGRESS = dockerError(409, 'removal of container abc is already in progress');

describe('confirmContainerRemoval', () => {
  it('returns once Docker removed it, and treats a 404 as already gone', async () => {
    const inspect = vi.fn();
    await confirmContainerRemoval({ remove: vi.fn().mockResolvedValue(undefined), inspect }, 'c1');
    await confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(dockerError(404, 'no such container')), inspect }, 'c1');
    expect(inspect).not.toHaveBeenCalled();
  });

  it('polls a removal already in progress until the inspect 404s', async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValue(dockerError(404, 'no such container'));
    await confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(IN_PROGRESS), inspect }, 'c1', 1_000, 1);
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  it('reads the in-progress message from the Docker JSON body too', async () => {
    const err = Object.assign(new Error('(HTTP code 409) conflict'), {
      statusCode: 409,
      json: { message: 'removal of container abc is already in progress' },
    });
    const inspect = vi.fn().mockRejectedValue(dockerError(404, 'gone'));
    await confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(err), inspect }, 'c1', 1_000, 1);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it('throws when the container never goes away, instead of reporting it gone', async () => {
    const inspect = vi.fn().mockResolvedValue({});
    await expect(
      confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(IN_PROGRESS), inspect }, 'c1', 30, 5),
    ).rejects.toThrow('Timed out after 30ms');
  });

  it('bounds an inspect that stalls', async () => {
    const inspect = vi.fn().mockReturnValue(new Promise(() => {}));
    await expect(
      confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(IN_PROGRESS), inspect }, 'c1', 30, 5),
    ).rejects.toThrow('Timed out');
  });

  it('bounds a REMOVE that stalls: a hung daemon must not hang the claim waiting on it', async () => {
    const remove = vi.fn().mockReturnValue(new Promise(() => {}));
    await expect(confirmContainerRemoval({ remove, inspect: vi.fn() }, 'c1', 30, 5)).rejects.toBeInstanceOf(
      ContainerRemovalPendingError,
    );
  });

  it('throws any other failure: a 409 that is not a removal, a 500', async () => {
    const inspect = vi.fn();
    await expect(
      confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(dockerError(409, 'container is paused')), inspect }, 'c1'),
    ).rejects.toThrow('paused');
    await expect(
      confirmContainerRemoval({ remove: vi.fn().mockRejectedValue(dockerError(500, 'daemon error')), inspect }, 'c1'),
    ).rejects.toThrow('daemon error');
    expect(inspect).not.toHaveBeenCalled();
  });
});
