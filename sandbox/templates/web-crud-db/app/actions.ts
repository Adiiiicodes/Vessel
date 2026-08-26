'use server';

import { getDb } from '@/lib/db';
import { submissions } from '@/lib/db/schema';
import { submissionSchema, type SubmissionInput } from '@/lib/validations';

export type ActionResult = { ok: true } | { ok: false; error: string };

/**
 * Server Action — runs only at request time (never during build), so calling
 * `getDb()` here is safe. Re-validates on the server (never trust the client),
 * then inserts a row via Drizzle.
 */
export async function createSubmission(input: SubmissionInput): Promise<ActionResult> {
  const parsed = submissionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: 'Invalid form data.' };
  }

  try {
    const db = getDb();
    await db.insert(submissions).values(parsed.data);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to save submission.',
    };
  }
}
