import * as path from 'node:path';

export type PathValidationResult =
  | { valid: true; normalized: string }
  | { valid: false; reason: 'empty' | 'absolute_path' | 'parent_traversal' | 'control_char' | 'too_long' };

const MAX_PATH_LENGTH = 1024;

/**
 * Validates a user-supplied path that will be joined to /app inside the
 * sandbox container. Defense-in-depth alongside argv-array exec — argv prevents
 * shell injection, this validator prevents traversal and control-char poisoning.
 */
export function validateRelPath(input: string): PathValidationResult {
  if (input.length === 0) return { valid: false, reason: 'empty' };
  if (input.length > MAX_PATH_LENGTH) return { valid: false, reason: 'too_long' };

  // Reject control characters (including null bytes)
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { valid: false, reason: 'control_char' };
    }
  }

  if (input.startsWith('/')) return { valid: false, reason: 'absolute_path' };

  // Reject any segment that is exactly '..' BEFORE normalization. path.posix.normalize
  // silently collapses trailing parent segments (e.g. 'src/foo/..' → 'src'), so a
  // post-normalize check alone misses these — they look like a normal path but signal
  // intent to escape. Reject any '..' segment in the raw input.
  if (input.split('/').some((segment) => segment === '..')) {
    return { valid: false, reason: 'parent_traversal' };
  }

  const normalized = path.posix.normalize(input);

  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    return { valid: false, reason: 'parent_traversal' };
  }
  if (normalized.startsWith('/')) return { valid: false, reason: 'absolute_path' };

  return { valid: true, normalized };
}
