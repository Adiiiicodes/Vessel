// Branded types (practice #18) — prevent type confusion across services
// e.g., UserId, ProjectId, GenerationId, Cents

/**
 * Branded type utility — creates nominal types from primitives.
 * Prevents passing an OrderId where UserId is expected.
 */
declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

// --- Domain Identifiers ---
export type UserId = Brand<string, 'UserId'>;
export type ProjectId = Brand<string, 'ProjectId'>;
export type GenerationId = Brand<string, 'GenerationId'>;
export type SessionId = Brand<string, 'SessionId'>;

// --- Monetary ---
export type Cents = Brand<number, 'Cents'>;

// --- Timestamps ---
export type UnixTimestamp = Brand<number, 'UnixTimestamp'>;

// --- Factory functions with validation ---
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[4][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createUserId(raw: string): UserId {
  if (!UUID_REGEX.test(raw)) {
    throw new Error(`Invalid UserId format: ${raw}`);
  }
  return raw as UserId;
}

export function createProjectId(raw: string): ProjectId {
  if (!UUID_REGEX.test(raw)) {
    throw new Error(`Invalid ProjectId format: ${raw}`);
  }
  return raw as ProjectId;
}

export function createGenerationId(raw: string): GenerationId {
  if (!UUID_REGEX.test(raw)) {
    throw new Error(`Invalid GenerationId format: ${raw}`);
  }
  return raw as GenerationId;
}

export function createSessionId(raw: string): SessionId {
  if (!UUID_REGEX.test(raw)) {
    throw new Error(`Invalid SessionId format: ${raw}`);
  }
  return raw as SessionId;
}

export function cents(amount: number): Cents {
  if (!Number.isInteger(amount) || amount < 0) {
    throw new Error(`Cents must be a non-negative integer: ${amount}`);
  }
  return amount as Cents;
}

export function unixTimestamp(seconds: number): UnixTimestamp {
  return seconds as UnixTimestamp;
}
