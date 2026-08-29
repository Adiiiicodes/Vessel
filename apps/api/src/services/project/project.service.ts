// Project service — orchestrates project list/detail reads and DTO mapping.
//
// Repository returns DB row shapes (snake_case, Date objects). This layer
// translates to the wire-format DTOs (camelCase, ISO strings) used by the
// /projects routes.

import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { config } from '../../config/index.js';
import { buildPreviewUrl as buildPreviewUrlUtil } from '../../utils/preview-url.util.js';
import { toIsoOrNull } from './utils/project.util.js';
import type { ProjectsRepository } from './project.repository.js';
import type { ContainerService } from '../sandbox/container.service.js';
import type { StorageService } from '../sandbox/storage.service.js';
import type { ResumeService } from '../sandbox/resume.service.js';
import type {
    ProjectRow,
    ProjectMessageRow,
    ProjectContainerRow,
    ProjectStatus,
    ProjectEngine,
    ProjectPlatform,
    ContainerStatus,
} from './types/project.types.js';
import type { ListQuery } from './types/project.dto.js';

export interface ProjectCardDto {
    id: string;
    title: string;
    status: ProjectStatus;
    isStarred: boolean;
    refinementCount: number;
    // Nullable: derived defensively from DB timestamps. A partially-written row
    // (e.g. a crashed generation) or schema drift can leave these null/invalid;
    // toCard falls back rather than throwing, and emits null only as a last
    // resort. Consumers must treat these as possibly-null.
    lastActivityAt: string | null;
    createdAt: string | null;
    // Null when the project has no container row. See project.repository.ts's
    // listForUser LEFT JOIN (BACKEND.md entry 11).
    containerStatus: ContainerStatus | null;
    // Which generation engine owns the project + the target platform. Mirrors
    // ProjectDetailDto's fields — the list card carries them too now, so the
    // frontend can derive a type tag (Website/Mobile app/Web + Mobile) straight
    // from the list response instead of needing the detail fetch.
    engine: ProjectEngine | null;
    platform: ProjectPlatform | null;
}

export interface ProjectMessageDto {
    id: string;
    role: ProjectMessageRow['role'];
    content: string;
    streamEvents: ProjectMessageRow['stream_events'];
    /**
     * Images the user sent with this message. References only — the bytes come
     * from GET /generate/attachments/:id/content (object URLs are presigned and
     * expire; see migration 049). Null on rows written before the column
     * existed and on messages with no images.
     */
    attachments: Array<{ id: string; contentType: string; bytes: number }> | null;
    // Nullable: mapped through toIsoOrNull, which yields null for an invalid /
    // unconvertible created_at (Invalid Date, schema drift) instead of throwing
    // and 500-ing the whole detail response. The column is NOT NULL in the DB,
    // but the DTO tells the truth about what the mapper can actually emit — same
    // defensive pattern as ProjectCardDto.lastActivityAt/createdAt.
    createdAt: string | null;
}

export interface ProjectContainerDto {
    status: string | null;
    previewUrl: string | null;
    port: number | null;
    /**
     * Second preview URL of a DUAL web+mobile project — the `mobile-<projectId>`
     * host serving the Expo web build. null for single-engine projects and for a
     * dual project whose mobile dev server isn't live, which is exactly how the
     * client decides whether to render the Web | Mobile tabs.
     */
    mobilePreviewUrl: string | null;
    /**
     * FIX-1c — lifecycle of a dual project's mobile lane, independent of
     * `mobilePreviewUrl` so the client can render "still starting" vs "gave up"
     * instead of reading an eternal null either way. null is the backward-compat
     * default: a single-engine project, an older backend, or a Redis miss all
     * mean "nothing to say" — the client falls back to its pre-existing
     * behavior. See ContainerState.mobileLane (sandbox.types.ts) and
     * SandboxPipelineService.armMobileLaneWatcher (pipeline.service.ts).
     */
    mobileLane: 'starting' | 'ready' | 'failed' | null;
}

export interface ProjectDetailDto extends ProjectCardDto {
    summary: string | null;
    terminationReason: string | null;
    // Which generation engine owns the project. The frontend uses this to decide
    // which workspace tabs to show (e.g. the Phone preview tab only appears for
    // mobile builds): 'web' = web, 'mobile' = mobile (Expo), 'both' = dual.
    engine: ProjectEngine;
    // Target platform — supersedes `engine` post-cutover (D3) and is the more
    // reliable mobile signal (set from the composer selector, not detected from
    // the generated files). The frontend prefers this for mobile vs web preview.
    platform: ProjectPlatform | null;
    container: ProjectContainerDto;
    messages: ProjectMessageDto[];
}

/**
 * Whether the preview PROXY can resolve a lane for this workspace right now.
 *
 * A THIRD ANSWER, because the two that were here answer a different question.
 * `container.status` is the `project_containers` row and `GET /sandbox/:id/
 * readiness` probes the in-container agent; both say yes before the proxy will
 * serve, because the lane is registered separately and can be seconds behind. A
 * client that framed the preview on either of those gets the proxy's 503 JSON
 * inside a cross-origin iframe whose body it cannot read, and no way to tell
 * that from the user's application.
 *
 * `lanes` are the names the host grammar uses (`web`, `api`, `mobile`), so a
 * client can ask about the one it means to frame rather than about "a preview".
 */
export interface PreviewLaneDto {
    registered: boolean;
    /** Which of the proxy's two sources answered, or null when neither did. */
    source: 'registry' | 'container' | null;
    lanes: string[];
}

// Slim counterpart to ProjectDetailDto for the 5s workspace poll — same
// project-row + container-row fields, no messages. See getStatus().
export interface ProjectStatusDto {
    id: string;
    status: ProjectStatus;
    terminationReason: string | null;
    container: ProjectContainerDto;
    preview: PreviewLaneDto;
    lastActivityAt: string | null;
}

const VALID_STATUSES: ProjectStatus[] = ['generating', 'ready', 'ready_with_warnings', 'failed'];

export interface ResumeResult {
    previewUrl: string;
    port: number;
}

export class ProjectsService {
    constructor(
        private readonly repo: ProjectsRepository,
        private readonly containerSvc: ContainerService,
        private readonly storage: StorageService,
        private readonly log: FastifyBaseLogger,
        private readonly resumeSvc: ResumeService,
    ) {}

    async listForUser(
        userId: string,
        query: ListQuery,
    ): Promise<{ items: ProjectCardDto[]; nextCursor: string | null }> {
        const statuses = query.status
            ? (query.status.split(',').map((s) => s.trim()) as ProjectStatus[])
                  .filter((s) => VALID_STATUSES.includes(s))
            : undefined;
        const containerStatuses = query.container
            ? query.container.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;

        const repoArgs: Parameters<typeof this.repo.listForUser>[0] = {
            userId,
            limit: query.limit ?? 20,
        };
        if (query.cursor !== undefined) repoArgs.cursor = query.cursor;
        if (query.starred !== undefined) repoArgs.starred = query.starred;
        if (statuses !== undefined) repoArgs.statuses = statuses;
        if (containerStatuses !== undefined) repoArgs.containerStatuses = containerStatuses;

        const { items, nextCursor } = await this.repo.listForUser(repoArgs);

        // Second layer of defense: a single malformed row must not 500 the whole
        // list. toCard is already defensive, but if mapping a row still throws
        // for any reason, skip that one row (logging a warning) and return the
        // rest — the user still sees all their good projects.
        const cards: ProjectCardDto[] = [];
        for (const row of items) {
            try {
                cards.push(this.toCard(row, row.container_status ?? null));
            } catch (err) {
                this.log.warn(
                    { err, projectId: (row as Partial<ProjectRow> | null)?.id },
                    'project_card_map_failed',
                );
            }
        }

        return {
            items: cards,
            nextCursor,
        };
    }

    // Slim counterpart to getDetail for the 5s workspace poll — project row +
    // container row only, no findMessages call (that's the expensive part on
    // long-lived projects: every message ships with its full stream-event log).
    //
    // READ gate, so `findByIdForMember` (owner OR team member), not
    // `findByIdForUser` (owner only). T077's rule in one line: reads follow
    // membership, mutations and lifecycle stay with the owner. The full
    // argument, including what this deliberately does not grant, is in
    // services/team/membership.ts.
    async getStatus(
        projectId: string,
        userId: string,
    ): Promise<ProjectStatusDto> {
        const project = await this.repo.findByIdForMember(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }

        const [container, preview] = await Promise.all([
            this.repo.findContainerByProject(projectId),
            // Best effort, and it says so by answering `registered: false`
            // rather than throwing: a status poll that 500s because Redis
            // blinked takes the boot interstitial's own reason with it.
            this.containerSvc.previewLanes(projectId).catch(() => ({
                registered: false,
                source: null as 'registry' | 'container' | null,
                lanes: [] as string[],
            })),
        ]);

        return {
            id: project.id,
            status: project.status,
            terminationReason: project.termination_reason,
            container: await this.toContainerDto(projectId, container),
            preview,
            lastActivityAt: toIsoOrNull(project.last_activity_at) ?? toIsoOrNull(project.created_at),
        };
    }

    // READ gate — membership, not ownership (T077). See getStatus above.
    async getDetail(
        projectId: string,
        userId: string,
    ): Promise<ProjectDetailDto> {
        const project = await this.repo.findByIdForMember(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }

        const [messages, container] = await Promise.all([
            this.repo.findMessages(projectId),
            this.repo.findContainerByProject(projectId),
        ]);

        const containerDto = await this.toContainerDto(projectId, container);

        return {
            ...this.toCard(project, container?.status ?? null),
            summary: project.summary,
            terminationReason: project.termination_reason,
            engine: project.engine,
            platform: project.platform ?? null,
            container: containerDto,
            messages: messages.map((m) => ({
                id: m.id,
                role: m.role,
                content: m.content,
                streamEvents: m.stream_events,
                // snake_case in the JSONB column (it mirrors the upload
                // response shape), camelCase on the wire like every other DTO
                // field. A row predating the column reads as null.
                attachments:
                    m.attachments?.map((a) => ({
                        id: a.id,
                        contentType: a.content_type,
                        bytes: a.bytes,
                    })) ?? null,
                // toIsoOrNull tolerates a null/invalid created_at: one bad
                // message row degrades to createdAt:null instead of throwing
                // .toISOString() and 500-ing GET /projects/:id for all messages.
                createdAt: toIsoOrNull(m.created_at),
            })),
        };
    }

    async patch(
        projectId: string,
        userId: string,
        patch: { title?: string; isStarred?: boolean },
    ): Promise<void> {
        const project = await this.repo.findByIdForUser(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }
        if (patch.title !== undefined) {
            await this.repo.renameProject(projectId, userId, patch.title);
        }
        if (patch.isStarred !== undefined) {
            await this.repo.setStarred(projectId, userId, patch.isStarred);
        }
    }

    // OWNER ONLY, and it stays that way. Deleting removes the volume and the
    // artifact; team membership is a sharing decision, not a licence to destroy
    // somebody's work. `findByIdForUser`, deliberately — see T077.
    async deleteProject(projectId: string, userId: string): Promise<void> {
        const project = await this.repo.findByIdForUser(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }

        // Capture container + artifact references *before* deleting the project
        // row, because ON DELETE CASCADE will drop the project_containers row.
        const container = await this.repo.findContainerByProject(projectId);
        const artifactUrl = project.artifact_url;

        // Delete the project row first — this is the user-visible action.
        // Cleanup of Docker container + S3 artifact is best-effort: failures
        // here become orphan resources for the janitor to GC, not an error
        // surfaced to the user (who already sees the project as deleted).
        await this.repo.deleteProject(projectId, userId);

        if (container) {
            try {
                await this.containerSvc.destroyProjectContainer({
                    containerId: container.container_id,
                    imageId: container.image_id,
                });
            } catch (err) {
                this.log.warn(
                    { err, projectId, containerId: container.container_id },
                    'delete_project_container_destroy_failed',
                );
            }
        }

        // Remove the project's durable workspace volume (vsl-ws-<id>).
        // removeProjectVolume is best-effort (never throws); without this the
        // volume orphans on disk forever after the project is deleted.
        await this.containerSvc.volumes.removeProjectVolume(projectId);

        if (artifactUrl) {
            try {
                await this.storage.deleteArtifact(artifactUrl);
            } catch (err) {
                this.log.warn(
                    { err, projectId, artifactUrl },
                    'delete_project_artifact_delete_failed',
                );
            }
        }
    }

    async resume(projectId: string, userId: string): Promise<ResumeResult> {
        const project = await this.repo.findByIdForUser(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }

        const result = await this.resumeSvc.resume(projectId);
        return {
            previewUrl: this.buildPreviewUrl(projectId, result.previewPort),
            port: result.previewPort,
        };
    }

    async stop(projectId: string, userId: string): Promise<void> {
        const project = await this.repo.findByIdForUser(projectId, userId);
        if (!project) {
            throw new AppError('Project not found', {
                code: 'PROJECT_NOT_FOUND',
                statusCode: 404,
            });
        }
        await this.containerSvc.stopProjectContainer(projectId);
    }

    // Build the iframe preview URL, mirroring pipeline.service.ts
    // (bootPreviewBestEffort) so the DETAIL/resume API agrees with what the
    // pipeline actually serves. Resolution lives in one shared util:
    //   • SUBDOMAIN: PREVIEW_HOST_SUFFIX set → `<scheme>://<id><suffix>/`
    //     (e.g. https://<id>.testing.preview.microdolphin.com/) — served by the
    //     PreviewProxyServer. This is the proper per-project preview.
    //   • PATH PROXY: PREVIEW_BASE_URL set → `${base}/${projectId}` (legacy).
    //   • LOCAL: neither set → direct `http://<host>:<port>/`.
    // preview_port is threaded in by the caller (getDetail has the container
    // row; resume has the ResumeResult) since the direct URL needs the port.
    private buildPreviewUrl(projectId: string, previewPort: number): string {
        return buildPreviewUrlUtil(projectId, previewPort, {
            hostSuffix: config.preview.hostSuffix,
            publicScheme: config.preview.publicScheme,
            previewBaseUrl: config.docker.previewBaseUrl,
            previewHost: config.docker.previewHost,
        });
    }

    /**
     * Container DTO, including the DUAL project's SECOND preview URL.
     *
     * `mobilePreviewUrl` is read from the Redis ContainerState rather than the
     * project_containers row on purpose: the mobile lane's host port is assigned by
     * Docker at container create (see container-launcher's `3001/tcp` binding), so
     * unlike preview_port there is no allocator row and no column to persist — the
     * live container state IS the source of truth, and it is the very same key the
     * preview proxy resolves `mobile-<projectId>` from. That keeps the URL the API
     * advertises and the URL the proxy will actually serve from ever disagreeing.
     *
     * Best-effort: a Redis miss/hiccup degrades to null (no Mobile tab), never to a
     * failed detail/status response.
     *
     * The same live state also decides whether a WEB preview URL may be advertised
     * at all. `project_containers` is flipped to 'running' with `preview_port` set
     * UNCONDITIONALLY at the end of a generation (deliberately — the Code panel and
     * the idle reaper both need that row), so deriving `previewUrl` from the row
     * alone advertised a website preview for runs whose dev server never came up:
     * the client iframed a dead upstream and polled "Starting your preview…"
     * forever. Redis is the only store that knows what is actually LISTENING, so it
     * gets the veto — conservatively, in the two shapes it can prove.
     */
    private async toContainerDto(
        projectId: string,
        container: ProjectContainerRow | null,
    ): Promise<ProjectContainerDto> {
        if (!container) {
            return { status: null, previewUrl: null, port: null, mobilePreviewUrl: null, mobileLane: null };
        }
        const running = container.status === 'running';
        let mobilePreviewUrl: string | null = null;
        let mobileLane: ProjectContainerDto['mobileLane'] = null;
        let status: string | null = container.status;
        let previewUrl: string | null =
            running && container.preview_port
                ? this.buildPreviewUrl(projectId, container.preview_port)
                : null;
        if (running) {
            const state = await this.containerSvc.getState(projectId).catch(() => null);
            mobilePreviewUrl = state?.mobilePort ? (state.mobilePreviewUrl ?? null) : null;
            // FIX-1c — unlike mobilePreviewUrl (only meaningful once the lane is
            // actually live), the whole POINT of mobileLane is to say something
            // BEFORE that: 'starting' while the resume watcher is still polling,
            // 'failed' once it has given up. So it must NOT be gated on
            // state.mobilePort the way mobilePreviewUrl is above — that would hide
            // exactly the states the frontend needs to distinguish "still coming
            // up" from "gave up" while there is no URL yet either way.
            mobileLane = state?.mobileLane ?? null;
            // Rule 1 — no state (Redis miss / expired TTL): trust the row exactly as before.
            if (state) {
                // Rule 2 — Redis is written 'failed' ONLY when the run had no live preview on
                // any lane, so it is a safe terminal signal to surface over the row's status
                // (the row itself stays 'running' for the reaper + the Code panel).
                if (state.status === 'failed') {
                    status = 'failed';
                } else if (state.status === 'running' && !state.port && state.mobilePort) {
                    // Rule 3 — the known DUAL shape: the mobile lane is up (mobilePort) but the
                    // website lane never registered a port, so there is no web preview to show.
                    previewUrl = null;
                }
            }
        }
        return {
            status,
            previewUrl,
            port: container.preview_port ?? null,
            mobilePreviewUrl: mobilePreviewUrl || null,
            mobileLane,
        };
    }

    private toCard(row: ProjectRow, containerStatus: ContainerStatus | null): ProjectCardDto {
        // Dates are the main hazard: row.last_activity_at / row.created_at may be
        // null/undefined or an invalid Date on a partially-written row, and
        // calling .toISOString() on those throws and 500s the whole list. Guard
        // each, and prefer created_at when last_activity_at is missing.
        const createdAt = toIsoOrNull(row.created_at);
        const lastActivityAt = toIsoOrNull(row.last_activity_at) ?? createdAt;

        // Other fields could also be null on a drifted/half-written row. Fall
        // back to safe defaults rather than passing null through to consumers
        // (and to the response schema, which still requires these non-null).
        return {
            id: row.id,
            title: row.title ?? 'Untitled',
            status: row.status,
            isStarred: row.is_starred ?? false,
            refinementCount: row.refinement_count ?? 0,
            lastActivityAt,
            createdAt,
            containerStatus,
            engine: row.engine ?? null,
            platform: row.platform ?? null,
        };
    }
}
