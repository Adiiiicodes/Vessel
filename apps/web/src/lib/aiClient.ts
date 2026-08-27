/**
 * AI Client
 *
 * Typed wrappers around the three AI socket events:
 *   - streamSuggest       → real-time inline completion (streaming)
 *   - explainSelection    → code explanation (single response via Promise)
 *   - streamDebugError    → AI Error Detective (streaming)
 *
 * All functions accept the Socket instance and return cleanup/cancel functions
 * so callers can abort in-flight requests when the component unmounts.
 */

import { AiClientEvents, AiServerEvents } from './ai-events';
import type { Socket } from './socket';

// ── Shared types ─────────────────────────────────────────────────────────────

export interface AISuggestionChunk {
  requestId: string;
  chunk: string;
  isFinal: boolean;
  error?: string;
}

export interface AIExplainResult {
  requestId: string;
  explanation: string;
  error?: string;
}

export interface AIErrorFixChunk {
  requestId: string;
  chunk: string;
  isFinal: boolean;
  error?: string;
}

// ── Unique request ID factory ────────────────────────────────────────────────
function makeRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// ── Feature 1: Inline completion ─────────────────────────────────────────────

export interface SuggestParams {
  content: string;
  cursorLine: number;
  language: string;
  filepath: string;
  projectType?: string;
}

/**
 * Stream an inline code completion via WebSocket.
 *
 * @returns Cleanup function — call it to cancel the in-flight request.
 */
export function streamSuggest(
  socket: Socket,
  params: SuggestParams,
  onChunk: (chunk: string) => void,
  onDone: () => void,
  onError?: (err: string) => void,
): () => void {
  const requestId = makeRequestId('suggest');

  const handler = (data: AISuggestionChunk) => {
    if (data.requestId !== requestId) return;

    if (data.error) {
      onError?.(data.error);
      socket.off(AiServerEvents.AI_SUGGESTION, handler);
      return;
    }

    if (data.chunk) onChunk(data.chunk);

    if (data.isFinal) {
      socket.off(AiServerEvents.AI_SUGGESTION, handler);
      onDone();
    }
  };

  socket.on(AiServerEvents.AI_SUGGESTION, handler);
  socket.emit(AiClientEvents.AI_SUGGEST, { requestId, ...params });

  // Return cancel: removes listener and the server will detect the next
  // ai-suggest event from this socket as a cancellation signal.
  return () => socket.off(AiServerEvents.AI_SUGGESTION, handler);
}

// ── Feature 2: Code explanation ───────────────────────────────────────────────

export interface ExplainParams {
  selection: string;
  language: string;
  filename: string;
  level?: 'brief' | 'detailed' | 'withExamples';
}

/**
 * Request a code explanation and wait for the single response.
 *
 * @returns Promise<string> — resolves with the explanation text.
 */
export function explainSelection(
  socket: Socket,
  params: ExplainParams,
  timeoutMs = 25000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = makeRequestId('explain');
    let settled = false;

    const handler = (data: AIExplainResult) => {
      if (data.requestId !== requestId) return;
      socket.off(AiServerEvents.AI_EXPLAIN_RESULT, handler);
      clearTimeout(timer);
      settled = true;
      if (data.error) reject(new Error(data.error));
      else resolve(data.explanation);
    };

    socket.on(AiServerEvents.AI_EXPLAIN_RESULT, handler);
    socket.emit(AiClientEvents.AI_EXPLAIN, { requestId, ...params });

    const timer = setTimeout(() => {
      if (settled) return;
      socket.off(AiServerEvents.AI_EXPLAIN_RESULT, handler);
      reject(new Error('AI explain request timed out'));
    }, timeoutMs);
  });
}

// ── Feature 3: AI Error Detective ─────────────────────────────────────────────

export interface DebugErrorParams {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  filepath: string;
  fileContent: string;
  language: string;
  projectId?: string;
  /** Current working directory in the container */
  cwd?: string;
  projectType?: string;
}

/**
 * Stream an AI error analysis (Error Detective).
 *
 * @param onChunk    Called with each streamed text chunk
 * @param onDone     Called with the full accumulated text when the stream ends
 *
 * @returns Cleanup function to cancel the stream.
 */
export function streamDebugError(
  socket: Socket,
  params: DebugErrorParams,
  onChunk: (chunk: string) => void,
  onDone: (fullText: string) => void,
  onError?: (err: string) => void,
): () => void {
  const requestId = makeRequestId('debug');
  let accumulated = '';

  const handler = (data: AIErrorFixChunk) => {
    if (data.requestId !== requestId) return;

    if (data.error) {
      onError?.(data.error);
      socket.off(AiServerEvents.AI_ERROR_FIX, handler);
      return;
    }

    if (data.chunk) {
      accumulated += data.chunk;
      onChunk(data.chunk);
    }

    if (data.isFinal) {
      socket.off(AiServerEvents.AI_ERROR_FIX, handler);
      onDone(accumulated);
    }
  };

  socket.on(AiServerEvents.AI_ERROR_FIX, handler);
  socket.emit(AiClientEvents.AI_DEBUG_ERROR, { requestId, ...params });

  return () => socket.off(AiServerEvents.AI_ERROR_FIX, handler);
}
