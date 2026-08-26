// Phase B2 — Per-container diagnostic ring buffer.
//
// Captures the first 500 lines of stdout/stderr from the Anton boot exec.
// Used to debug bind / boot failures: a tail of this buffer is surfaced
// via `GET /sandbox/diagnostics/:projectId` (B3 wires the route).

const MAX_LINES = 500;

interface BufferEntry {
  lines: string[];        // ring buffer (oldest at index 0 after wrap)
  cursor: number;         // next write position; cursor % MAX_LINES
}

export class DiagnosticBuffer {
  private readonly buffers = new Map<string, BufferEntry>();

  /** Append a chunk (may contain multiple newline-separated lines). */
  append(containerId: string, chunk: string): void {
    if (!chunk) return;
    let entry = this.buffers.get(containerId);
    if (!entry) {
      entry = { lines: [], cursor: 0 };
      this.buffers.set(containerId, entry);
    }
    for (const raw of chunk.split('\n')) {
      const line = raw.trimEnd();
      if (!line) continue;
      if (entry.lines.length < MAX_LINES) {
        entry.lines.push(line);
      } else {
        // Wrap-around. cursor points at the slot to overwrite.
        const slot = entry.cursor % MAX_LINES;
        entry.lines[slot] = line;
      }
      entry.cursor++;
    }
  }

  /**
   * Return the last `n` lines in chronological order. Defaults to all
   * available (up to MAX_LINES).
   */
  tail(containerId: string, n: number = MAX_LINES): string[] {
    const entry = this.buffers.get(containerId);
    if (!entry || entry.lines.length === 0) return [];
    if (entry.lines.length < MAX_LINES) {
      // No wrap-around yet — slice the tail.
      return entry.lines.slice(Math.max(0, entry.lines.length - n));
    }
    // Wrap-around active. Reconstruct in order starting from cursor.
    const start = entry.cursor % MAX_LINES;
    const ordered = [...entry.lines.slice(start), ...entry.lines.slice(0, start)];
    return ordered.slice(Math.max(0, ordered.length - n));
  }

  /** Discard a container's buffer (called when container is destroyed). */
  clear(containerId: string): void {
    this.buffers.delete(containerId);
  }

  /** Diagnostic: number of containers currently buffered. */
  size(): number {
    return this.buffers.size;
  }
}
