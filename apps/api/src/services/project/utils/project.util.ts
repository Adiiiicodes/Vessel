// Project utility functions

/**
 * Convert a DB timestamp into an ISO string, tolerating null/undefined, Date
 * objects (possibly Invalid Date), and date-like strings (schema drift).
 * Returns null when the value cannot be turned into a valid date — never throws.
 *
 * Shared by the project service (DTO mapping) and the project repository
 * (pagination cursor) so a single half-written/drifted timestamp row can't
 * 500 a whole list/detail response by throwing inside a `.toISOString()` call.
 */
export function toIsoOrNull(value: unknown): string | null {
    if (value == null) return null;
    const date = value instanceof Date ? value : new Date(value as string);
    const time = date.getTime();
    if (Number.isNaN(time)) return null;
    return date.toISOString();
}
