// @vessel/shared — barrel export

// Errors
export {
  AppError,
  type ErrorMetadata,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  TooManyRequestsError,
  InternalServerError,
  ServiceUnavailableError,
} from './errors/index.js';

// Types
export {
  type Brand,
  type UserId,
  type ProjectId,
  type GenerationId,
  type SessionId,
  type Cents,
  type UnixTimestamp,
  createUserId,
  createProjectId,
  createGenerationId,
  createSessionId,
  cents,
  unixTimestamp,
  type SortOrder,
  type PaginationParams,
  type PaginatedResult,
  type ApiResponse,
  type TokenPair,
  type JwtPayload,
  type CodeGeneratedEvent,
  type TokensUsedEvent,
  type LlmCall,
} from './types/index.js';

// Schemas
export {
  PaginationQuerySchema,
  type PaginationQuery,
  PaginationMetaSchema,
  type PaginationMeta,
  ErrorResponseSchema,
  type ErrorResponse,
  IdParamSchema,
  type IdParam,
  UuidSchema,
  type Uuid,
  EmailSchema,
  type Email,
} from './schemas/index.js';
