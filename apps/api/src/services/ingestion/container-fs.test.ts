// Unit tests for the container-backed RepoFileSystem (mocked exec — no container).

import { describe, it, expect, vi } from 'vitest';
import { createContainerFileSystem } from './container-fs.js';
import type { ContainerExecResult } from './repo-clone.util.js';

function ok(stdout: string): ContainerExecResult {
    return { stdout, stderr: '', exitCode: 0 };
}

describe('createContainerFileSystem', () => {
    it('listFiles parses find output, strips "./", drops blanks; command prunes heavy dirs', async () => {
        const exec = vi.fn(
            async (_id: string, cmd: string): Promise<ContainerExecResult> => {
                expect(cmd).toContain('find');
                expect(cmd).toContain('node_modules');
                expect(cmd).toContain('.git');
                return ok('./package.json\n./src/index.ts\n\n./README.md\n');
            },
        );
        const fs = createContainerFileSystem('c1', exec);
        expect(await fs.listFiles()).toEqual(['package.json', 'src/index.ts', 'README.md']);
    });

    it('listFiles returns [] on non-zero exit', async () => {
        const exec = vi.fn(
            async (): Promise<ContainerExecResult> => ({ stdout: '', stderr: 'boom', exitCode: 1 }),
        );
        expect(await createContainerFileSystem('c1', exec).listFiles()).toEqual([]);
    });

    it('readFile returns text content and targets the right path', async () => {
        const exec = vi.fn(
            async (_id: string, cmd: string): Promise<ContainerExecResult> => {
                expect(cmd).toContain('/app/src/index.ts');
                return ok('export const x = 1;\n');
            },
        );
        expect(await createContainerFileSystem('c1', exec).readFile('src/index.ts')).toBe(
            'export const x = 1;\n',
        );
    });

    it('readFile rejects unsafe / traversal paths WITHOUT calling exec', async () => {
        const exec = vi.fn();
        const fs = createContainerFileSystem('c1', exec);
        expect(await fs.readFile('../etc/passwd')).toBeNull();
        expect(await fs.readFile('a;rm -rf /')).toBeNull();
        expect(await fs.readFile('a b')).toBeNull();
        expect(exec).not.toHaveBeenCalled();
    });

    it('readFile returns null on non-zero exit (missing / binary)', async () => {
        const exec = vi.fn(
            async (): Promise<ContainerExecResult> => ({ stdout: '', stderr: '', exitCode: 1 }),
        );
        expect(await createContainerFileSystem('c1', exec).readFile('bin/blob')).toBeNull();
    });
});
