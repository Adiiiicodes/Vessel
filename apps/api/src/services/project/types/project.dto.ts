// TypeBox request/response schemas for the /projects routes.
//
// These are the public DTOs — wire format only. Internal DB row shapes
// live in `project.types.ts`.

import { Type, type Static } from '@sinclair/typebox';

const ProjectStatusSchema = Type.Union([
    Type.Literal('generating'),
    Type.Literal('ready'),
    // completed_no_preview: usable, refinable code whose live preview never went
    // healthy. Written by onStreamEnd; must be serializable here or the project
    // list/detail routes 500 on serialization (fast-json-stringify enum reject).
    Type.Literal('ready_with_warnings'),
    Type.Literal('failed'),
]);

export const ContainerStatusSchema = Type.Union([
    Type.Literal('provisioning'),
    Type.Literal('running'),
    Type.Literal('stopped'),
    Type.Literal('resuming'),
    Type.Literal('failed'),
    Type.Literal('destroyed'),
]);

// Mirrors QuestionOption in
// services/generation/questions/questions.types.ts. The image fields are
// OPTIONAL there and optional here, but they MUST be declared: fast-json-stringify
// serializes strictly against this schema and silently DROPS undeclared
// properties — so a replayed `question_asked` event (project detail /
// messages) lost kind/imageUrl/thumbUrl/alt and an image picker re-rendered
// from history as a plain text question with no pictures. Adding a field to
// QuestionOption without adding it here reintroduces exactly that gap.
const QuestionOptionSchema = Type.Object({
    id: Type.String(),
    label: Type.String(),
    description: Type.Optional(Type.String()),
    recommended: Type.Optional(Type.Boolean()),
    kind: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('image')])),
    imageUrl: Type.Optional(Type.String()),
    thumbUrl: Type.Optional(Type.String()),
    alt: Type.Optional(Type.String()),
});

const QuestionSchema = Type.Object({
    id: Type.String(),
    text: Type.String(),
    options: Type.Array(QuestionOptionSchema),
    multiSelect: Type.Boolean(),
});

const AnswerEntrySchema = Type.Object({
    questionId: Type.String(),
    optionIds: Type.Array(Type.String()),
});

export const StreamEventSchema = Type.Union([
    Type.Object({
        type: Type.Literal('file_write'),
        path: Type.String(),
        ts: Type.String(),
    }),
    Type.Object({
        type: Type.Literal('status'),
        value: Type.String(),
        ts: Type.String(),
    }),
    Type.Object({
        type: Type.Literal('error'),
        message: Type.String(),
        ts: Type.String(),
    }),
    Type.Object({
        type: Type.Literal('cost_update'),
        costUsd: Type.Number(),
        ts: Type.String(),
    }),
    Type.Object({
        type: Type.Literal('question_asked'),
        questionSetId: Type.String(),
        phase: Type.Union([Type.Literal('pre_build'), Type.Literal('mid_build')]),
        deadlineAt: Type.String(),
        questions: Type.Array(QuestionSchema),
        ts: Type.String(),
    }),
    Type.Object({
        type: Type.Literal('question_resolved'),
        questionSetId: Type.String(),
        source: Type.Union([
            Type.Literal('user'),
            Type.Literal('recommended_button'),
            Type.Literal('timeout'),
        ]),
        answers: Type.Array(AnswerEntrySchema),
        ts: Type.String(),
    }),
]);

export const ProjectCardSchema = Type.Object({
    id: Type.String({ format: 'uuid' }),
    title: Type.String(),
    status: ProjectStatusSchema,
    isStarred: Type.Boolean(),
    refinementCount: Type.Integer(),
    // Nullable: a partially-written / schema-drifted row may have a null or
    // invalid timestamp. The service falls back (last_activity_at -> created_at)
    // and only emits null when both are unusable — never throws. Serializing
    // null here requires the schema to permit it (fast-json-stringify would
    // otherwise mangle it), so these are unions with Null.
    lastActivityAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
    createdAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
    // Null when the project has no container row (e.g. import-in-progress, or
    // never provisioned). Lets the projects list distinguish a live/resumable
    // preview from a genuinely-ready-but-stopped one (BACKEND.md entry 11).
    containerStatus: Type.Union([ContainerStatusSchema, Type.Null()]),
    // Which generation engine owns the project + the target platform. Already
    // fetched by listForUser's `SELECT p.*` but previously dropped before
    // serialization — the list card now carries them too (not just the detail
    // response) so the frontend can show a type tag (Website/Mobile app/Web +
    // Mobile) without a per-project detail fetch. MUST be declared here or
    // fast-json-stringify silently strips them from the response.
    engine: Type.Union([
        Type.Literal('web'),
        Type.Literal('mobile'),
        Type.Literal('both'),
        Type.Null(),
    ]),
    platform: Type.Union([Type.Literal('web'), Type.Literal('mobile'), Type.Null()]),
});

export const MessageSchema = Type.Object({
    id: Type.String({ format: 'uuid' }),
    role: Type.Union([
        Type.Literal('user'),
        Type.Literal('assistant'),
        Type.Literal('system'),
    ]),
    content: Type.String(),
    streamEvents: Type.Array(StreamEventSchema),
    /**
     * Images the user sent with this message (migration 049). REFERENCES ONLY —
     * the bytes come from GET /generate/attachments/:id/content, because object
     * URLs are presigned and would be dead by the time the user revisits.
     *
     * Nullable rather than defaulting to `[]`: every row written before the
     * column existed is null, and fast-json-stringify needs the union to emit
     * it rather than mangling it (same reason as `createdAt` below).
     */
    attachments: Type.Union([
        Type.Array(
            Type.Object({
                id: Type.String(),
                contentType: Type.String(),
                bytes: Type.Integer(),
            }),
        ),
        Type.Null(),
    ]),
    // Nullable: the service maps created_at through toIsoOrNull, which emits null
    // for an invalid/unconvertible timestamp instead of throwing. Serializing
    // null requires the schema to permit it (fast-json-stringify would otherwise
    // mangle it), so this is a union with Null — mirrors ProjectCardSchema dates.
    createdAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
});

export const ProjectDetailSchema = Type.Object({
    ...ProjectCardSchema.properties,
    summary: Type.Union([Type.String(), Type.Null()]),
    terminationReason: Type.Union([Type.String(), Type.Null()]),
    // Which generation engine owns the project + the target platform. The
    // frontend uses these to decide mobile vs web presentation (the phone-frame
    // preview + the Phone workspace tab). Both MUST be declared here or
    // fast-json-stringify silently strips them from the response — which is
    // exactly why every mobile preview rendered full-bleed (engine arrived
    // undefined). `platform` supersedes `engine` post-cutover (D3) and is the
    // more reliable mobile signal (set from the composer selector, not detected).
    engine: Type.Union([
        Type.Literal('web'),
        Type.Literal('mobile'),
        Type.Literal('both'),
        Type.Null(),
    ]),
    platform: Type.Union([Type.Literal('web'), Type.Literal('mobile'), Type.Null()]),
    container: Type.Object({
        status: Type.Union([ContainerStatusSchema, Type.Null()]),
        previewUrl: Type.Union([Type.String(), Type.Null()]),
        port: Type.Union([Type.Integer(), Type.Null()]),
        // DUAL web+mobile projects only: the second preview host
        // (`mobile-<projectId>`) serving the Expo web build. MUST be declared here
        // for the same reason `engine`/`platform` are — fast-json-stringify strips
        // any property the schema does not name, and the client keys its Web |
        // Mobile tabs off this being non-null.
        mobilePreviewUrl: Type.Union([Type.String(), Type.Null()]),
        // FIX-1c — dual mobile-lane lifecycle, independent of mobilePreviewUrl
        // (null while there's nothing to say — single-engine project, older
        // backend, or a Redis miss). MUST be declared here for the same
        // fast-json-stringify reason as mobilePreviewUrl above.
        mobileLane: Type.Union([
            Type.Literal('starting'),
            Type.Literal('ready'),
            Type.Literal('failed'),
            Type.Null(),
        ]),
    }),
    messages: Type.Array(MessageSchema),
});

// Slim counterpart to ProjectDetailSchema for the 5s workspace poll — same
// project-row + container-row fields, no messages (BACKEND.md entry 10).
export const ProjectStatusResponseSchema = Type.Object({
    id: Type.String({ format: 'uuid' }),
    status: ProjectStatusSchema,
    terminationReason: Type.Union([Type.String(), Type.Null()]),
    container: Type.Object({
        status: Type.Union([ContainerStatusSchema, Type.Null()]),
        previewUrl: Type.Union([Type.String(), Type.Null()]),
        port: Type.Union([Type.Integer(), Type.Null()]),
        // DUAL web+mobile projects only: the second preview host
        // (`mobile-<projectId>`) serving the Expo web build. MUST be declared here
        // for the same reason `engine`/`platform` are — fast-json-stringify strips
        // any property the schema does not name, and the client keys its Web |
        // Mobile tabs off this being non-null.
        mobilePreviewUrl: Type.Union([Type.String(), Type.Null()]),
        // FIX-1c — dual mobile-lane lifecycle, independent of mobilePreviewUrl
        // (null while there's nothing to say — single-engine project, older
        // backend, or a Redis miss). MUST be declared here for the same
        // fast-json-stringify reason as mobilePreviewUrl above.
        mobileLane: Type.Union([
            Type.Literal('starting'),
            Type.Literal('ready'),
            Type.Literal('failed'),
            Type.Null(),
        ]),
    }),
    // Whether the preview PROXY would resolve a lane for this workspace right
    // now — a different question from `container.status` and from the readiness
    // probe, both of which answer yes seconds before the proxy will serve. MUST
    // be declared here for the same reason `mobilePreviewUrl` is: anything the
    // schema does not name is silently stripped from the response, and the
    // symptom would be a client that waits for a field that never arrives.
    preview: Type.Object({
        registered: Type.Boolean(),
        source: Type.Union([
            Type.Literal('registry'),
            Type.Literal('container'),
            Type.Null(),
        ]),
        lanes: Type.Array(Type.String()),
    }),
    lastActivityAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
});

export const ListQuerySchema = Type.Object({
    cursor: Type.Optional(Type.String({ format: 'date-time' })),
    starred: Type.Optional(Type.Boolean()),
    status: Type.Optional(Type.String()),       // CSV: "generating,ready"
    container: Type.Optional(Type.String()),    // CSV: "running,stopped"
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
});

export const ListResponseSchema = Type.Object({
    items: Type.Array(ProjectCardSchema),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
});

export const PatchBodySchema = Type.Object({
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    isStarred: Type.Optional(Type.Boolean()),
});

export const ResumeResponseSchema = Type.Object({
    previewUrl: Type.String(),
    port: Type.Integer(),
});

export const MessageResponseSchema = Type.Object({
    message: Type.String(),
});

export const PromptBodySchema = Type.Object({
    prompt: Type.String({ minLength: 1, maxLength: 50000 }),
    // Wave C — image-context refine: optional reference-image attachment ids
    // (from POST /generate/attachments), resolved 4xx-fast in the route and folded
    // into the refine prompt (stage + transcribe + Unsplash) in runRefinementAstra.
    attachment_ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 5 })),
});

export const PromptResponseSchema = Type.Object({
    message: Type.String(),
    generationId: Type.String({ format: 'uuid' }),
});

// Route `:id` params — a project UUID. ajv-formats is NOT registered, so
// `format: 'uuid'` would be silently ignored; validate with a pattern instead.
// This rejects the empty/malformed id (e.g. a stale-closure `""` from the
// client) that otherwise flows straight into a uuid DB query and surfaces as a
// raw Postgres 500 ("invalid input syntax for type uuid") — now a clean 400.
export const IdParamsSchema = Type.Object({
    id: Type.String({
        pattern:
            '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    }),
});

export type ListQuery = Static<typeof ListQuerySchema>;
export type PatchBody = Static<typeof PatchBodySchema>;
export type PromptBody = Static<typeof PromptBodySchema>;
