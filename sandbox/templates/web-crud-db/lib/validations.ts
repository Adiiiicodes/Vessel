import { z } from 'zod';

/**
 * Shared validation schema — used by BOTH the client form (via
 * `@hookform/resolvers/zod`) and the server action, so validation rules
 * live in exactly one place.
 */
export const submissionSchema = z.object({
  name: z.string().min(1, 'Name is required').max(120),
  email: z.string().email('Enter a valid email'),
  message: z.string().min(1, 'Message is required').max(2000),
});

export type SubmissionInput = z.infer<typeof submissionSchema>;
