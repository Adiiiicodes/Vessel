import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { boundedExec } from './bounded-exec.js';

interface Fixture {
  stream: PassThrough;
  exec: Mock<[unknown], Promise<unknown>>;
  start: Mock<[unknown], Promise<PassThrough>>;
  demuxStream: Mock;
  resolve: () => Promise<Docker.Container>;
}

function fixture(exitCode: number | null = 0): Fixture {
  const stream = new PassThrough();
  const start = vi.fn<[unknown], Promise<PassThrough>>().mockResolvedValue(stream);
  const inspect = vi.fn().mockResolvedValue({ ExitCode: exitCode });
  const exec = vi.fn<[unknown], Promise<unknown>>().mockResolvedValue({ start, inspect });
  // stdout only: enough to prove capture, capping and draining.
  const demuxStream = vi.fn((source: PassThrough, out: NodeJS.WritableStream) => {
    source.on('data', (data: Buffer) => out.write(data));
  });
  const container = { exec, modem: { demuxStream } } as unknown as Docker.Container;
  return { stream, exec, start, demuxStream, resolve: () => Promise.resolve(container) };
}

const sh = (c: string): { cmd: string[] } => ({ cmd: ['sh', '-c', c] });

afterEach(() => {
  vi.useRealTimers();
});

describe('boundedExec', () => {
  it('captures output and the exit code, and preserves the requested identity', async () => {
    const f = fixture(3);
    const result = boundedExec(f.resolve, { ...sh('check'), user: 'vessel' });
    await vi.waitFor(() => expect(f.demuxStream).toHaveBeenCalled());
    f.stream.end('verified');
    expect(await result).toMatchObject({ stdout: 'verified', exitCode: 3, truncated: false });
    expect(f.exec).toHaveBeenCalledWith(expect.objectContaining({ Cmd: ['sh', '-c', 'check'], User: 'vessel' }));
  });

  it('bounds a Docker API request that never returns, and keeps the command out of the error', async () => {
    vi.useFakeTimers();
    const result = boundedExec(() => new Promise(() => {}), sh('git clone https://token@host'), { timeoutMs: 20 });
    const check = expect(result).rejects.toThrow(/^Sandbox command did not finish within 20ms$/);
    await vi.advanceTimersByTimeAsync(21);
    await check;
  });

  it('bounds a command that never exits, and destroys its stream', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const result = boundedExec(f.resolve, sh('sleep infinity'), { timeoutMs: 20 });
    const check = expect(result).rejects.toThrow('within 20ms');
    await vi.advanceTimersByTimeAsync(21);
    await check;
    expect(f.stream.destroyed).toBe(true);
  });

  it('cancels a silent stream without returning its partial output as success', async () => {
    const f = fixture();
    const controller = new AbortController();
    const result = boundedExec(f.resolve, sh('x'), { signal: controller.signal });
    const check = expect(result).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(f.demuxStream).toHaveBeenCalled());
    f.stream.write('partial');
    controller.abort();
    await check;
    expect(f.stream.destroyed).toBe(true);
  });

  it('fails on a prematurely closed stream (the container died mid-exec)', async () => {
    const f = fixture();
    const result = boundedExec(f.resolve, sh('x'));
    const check = expect(result).rejects.toThrow('closed before completion');
    await vi.waitFor(() => expect(f.demuxStream).toHaveBeenCalled());
    f.stream.destroy();
    await check;
  });

  it('does not start an already cancelled command', async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(boundedExec(f.resolve, sh('x'), { signal: controller.signal })).rejects.toThrow('cancelled');
    expect(f.exec).not.toHaveBeenCalled();
  });

  it('destroys a stream arriving after the host deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let deliver!: (stream: PassThrough) => void;
    f.start.mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    const result = boundedExec(f.resolve, sh('x'), { timeoutMs: 20 });
    const check = expect(result).rejects.toThrow('within 20ms');
    await vi.advanceTimersByTimeAsync(21);
    await check;
    deliver(f.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stream.destroyed).toBe(true);
  });

  it('rejects output past the cap by default: a cut-short file must not read as the whole one', async () => {
    const f = fixture();
    const result = boundedExec(f.resolve, { ...sh('cat big'), maxOutputBytes: 4 });
    const check = expect(result).rejects.toThrow('capture limit');
    await vi.waitFor(() => expect(f.demuxStream).toHaveBeenCalled());
    f.stream.write('123456');
    await check;
  });

  it('truncate mode drains past the cap and reports it', async () => {
    const f = fixture();
    const result = boundedExec(f.resolve, { ...sh('git diff'), maxOutputBytes: 4, onOverflow: 'truncate' });
    await vi.waitFor(() => expect(f.demuxStream).toHaveBeenCalled());
    f.stream.write('123456');
    f.stream.end('789');
    expect(await result).toMatchObject({ stdout: '1234', truncated: true });
  });

  it('writes stdin and closes it, over a hijacked stream', async () => {
    const f = fixture();
    // The PassThrough echoes: what was written to stdin comes back as output, and
    // the exec only finishes because stdin was ENDED.
    const result = await boundedExec(f.resolve, { cmd: ['cat'], stdin: 'token-bytes' });
    expect(result).toMatchObject({ stdout: 'token-bytes', exitCode: 0 });
    expect(f.exec).toHaveBeenCalledWith(expect.objectContaining({ AttachStdin: true }));
    expect(f.start).toHaveBeenCalledWith({ hijack: true, stdin: true });
  });
});
