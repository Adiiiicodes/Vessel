// Unit tests for the in-memory ustar builder used by
// FigmaService.fetchAndStageContext (dockerode putArchive payload). Verifies
// header layout, checksum, 512-byte padding, and the pinned staging paths.

import { describe, it, expect } from 'vitest';
import { buildTarArchive } from '../figma.service.js';

function readHeaderName(block: Buffer): string {
  return block.subarray(0, 100).toString('utf-8').replace(/\0+$/, '');
}

function readHeaderSize(block: Buffer): number {
  return parseInt(block.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim(), 8);
}

function readChecksum(block: Buffer): number {
  return parseInt(block.subarray(148, 156).toString('ascii').replace(/[\0 ]/g, ''), 8);
}

function computeChecksum(block: Buffer): number {
  // Header checksum is computed with the checksum field itself as 8 spaces.
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  return sum;
}

describe('buildTarArchive()', () => {
  const contextJson = Buffer.from(JSON.stringify({ version: '1' }), 'utf-8');
  const asset = Buffer.alloc(700, 7); // forces padding to 1024

  const archive = buildTarArchive([
    { path: '.figma' },
    { path: '.figma/assets' },
    { path: '.figma/figma-context.json', content: contextJson },
    { path: '.figma/assets/reference.png', content: asset },
  ]);

  it('aligns every block to 512 bytes and ends with the 1024-zero marker', () => {
    expect(archive.length % 512).toBe(0);
    expect(archive.subarray(archive.length - 1024).every((b) => b === 0)).toBe(true);
  });

  it('writes directory entries with trailing slashes and zero size', () => {
    const first = archive.subarray(0, 512);
    expect(readHeaderName(first)).toBe('.figma/');
    expect(readHeaderSize(first)).toBe(0);
    expect(first[156]).toBe('5'.charCodeAt(0)); // typeflag: directory
  });

  it('writes the pinned context path with the exact content bytes', () => {
    // blocks: [.figma/][.figma/assets/][context header][context data]...
    const header = archive.subarray(1024, 1536);
    expect(readHeaderName(header)).toBe('.figma/figma-context.json');
    expect(readHeaderSize(header)).toBe(contextJson.length);
    expect(header[156]).toBe('0'.charCodeAt(0)); // typeflag: file

    const data = archive.subarray(1536, 1536 + contextJson.length);
    expect(data.equals(contextJson)).toBe(true);
  });

  it('pads file contents to the next 512-byte boundary', () => {
    // context data (tiny) occupies one 512 block → asset header at 2048.
    const assetHeader = archive.subarray(2048, 2560);
    expect(readHeaderName(assetHeader)).toBe('.figma/assets/reference.png');
    expect(readHeaderSize(assetHeader)).toBe(700);
    // 700 bytes of data → two 512 blocks (2560..3584), then end marker.
    expect(archive.length).toBe(3584 + 1024);
  });

  it('produces valid ustar checksums', () => {
    for (const offset of [0, 512, 1024, 2048]) {
      const block = archive.subarray(offset, offset + 512);
      expect(readChecksum(block)).toBe(computeChecksum(block));
    }
  });
});
