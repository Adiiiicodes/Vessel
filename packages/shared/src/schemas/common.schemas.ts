// Common TypeBox schemas shared across services (practice #13)
// e.g., PaginationSchema, ErrorResponseSchema, IdParamSchema

import { Type, type Static } from '@sinclair/typebox';

// --- Pagination ---
export const PaginationQuerySchema = Type.Object({
  page: Type.Optional(Type.Integer({ minimum: 1, default: 1 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
});
export type PaginationQuery = Static<typeof PaginationQuerySchema>;

export const PaginationMetaSchema = Type.Object({
  page: Type.Integer(),
  limit: Type.Integer(),
  total: Type.Integer(),
  totalPages: Type.Integer(),
  hasNext: Type.Boolean(),
  hasPrev: Type.Boolean(),
});
export type PaginationMeta = Static<typeof PaginationMetaSchema>;

// --- Error Response ---
export const ErrorResponseSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }),
});
export type ErrorResponse = Static<typeof ErrorResponseSchema>;

// --- Common Params ---
export const IdParamSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
});
export type IdParam = Static<typeof IdParamSchema>;

// --- UUID String ---
export const UuidSchema = Type.String({ format: 'uuid' });
export type Uuid = Static<typeof UuidSchema>;

// --- Email String ---
export const EmailSchema = Type.String({ format: 'email', maxLength: 255 });
export type Email = Static<typeof EmailSchema>;
