// Figma service — OAuth (PKCE S256) + AES-256-GCM token storage, mirroring
// the github.service patterns. Tokens are decrypted ONLY inside this service;
// they never reach logs, responses, or container env.

import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import type { StorageService } from '../sandbox/storage.service.js';
import { resolveSandboxContainer } from '../sandbox/container-launcher.js';
import { FigmaRepository } from './figma.repository.js';
import { FigmaClient, parseFigmaUrl } from './utils/figma-client.util.js';
import { buildFaithfulNextFiles, type FaithfulRawCache } from './utils/figma-faithful.util.js';
import {
  buildFigmaBuildSpec,
  renderFigmaBuildSpecPrompt,
  type FigmaBuildSpec,
} from './utils/figma-buildspec.util.js';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectAssetCandidates,
  distillSubtree,
  figmaFileToDesignContext,
  type RenderedRefs,
} from './utils/figma-transform.util.js';
import {
  FigmaInvalidUrlError,
  FigmaNotConfiguredError,
  FigmaNotConnectedError,
  FigmaOAuthStateError,
  FigmaUpstreamError,
} from './utils/figma-errors.js';
import type {
  FigmaAssetRef,
  FigmaContext,
  FigmaFileNodesResponse,
  FigmaIrNode,
  FigmaNodeInclude,
  FigmaOAuthTokenResponse,
} from './types/figma.types.js';

const OAUTH_STATE_TTL_SECONDS = 600;
/** Timeout for OAuth token exchange/refresh requests to Figma. */
const OAUTH_FETCH_TIMEOUT_MS = 15_000;
/** Refresh when the access token is within 24h of expiry (90-day tokens). */
const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;
const FIGMA_AUTHORIZE_URL = 'https://www.figma.com/oauth';
const FIGMA_SCOPE = 'file_content:read';

// Ingestion limits (pinned contract: reference max dim <= 4000px / ~4MB file;
// assets: skip any single one > 5MB, cap ~40 total).
const NODES_FETCH_DEPTH = 12;
const REFERENCE_MAX_DIM = 4000;
const REFERENCE_MAX_BYTES = 4 * 1024 * 1024;
const ASSET_MAX_BYTES = 5 * 1024 * 1024;
const ASSET_COUNT_CAP = 40;
const DOWNLOAD_HARD_CAP_BYTES = 12 * 1024 * 1024;

/**
 * Presign TTL for re-hosted figma asset URLs. These URLs are baked into
 * figma-context.json, which outlives the default ~1h presign (the file
 * persists for the whole generation and is served over /internal/figma).
 * 7 days is the SigV4 maximum; consumers should still prefer `localPath`
 * (staged copies) and re-request /internal/figma/image for fresh URLs.
 */
const ASSET_URL_EXPIRES_SECONDS = 7 * 24 * 60 * 60;

// ─── Crypto helpers (AES-256-GCM, same wire format as github: iv:tag:ct) ────

function encryptToken(token: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + authTag.toString('hex') + ':' + encrypted.toString('hex');
}

function decryptToken(encryptedData: string, keyBase64: string): string {
  const parts = encryptedData.split(':');
  const ivHex = parts[0] ?? '';
  const authTagHex = parts[1] ?? '';
  const dataHex = parts[2] ?? '';
  const key = Buffer.from(keyBase64, 'base64');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(dataHex, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return decipher.update(encrypted).toString('utf-8') + decipher.final('utf-8');
}

interface OAuthStatePayload {
  userId: string;
  codeVerifier: string;
}

/** A file to stage into the container under /app (path is /app-relative). */
export interface StagedFile {
  path: string;
  buffer: Buffer;
}

/** Full ingestion result — context JSON plus the asset buffers for staging. */
export interface IngestedDesign {
  context: FigmaContext;
  files: StagedFile[];
}

/**
 * The generation-ready design payload: the structured FigmaBuildSpec plus the
 * bounded, enforcing prompt block to inline into the generation prompt. Returned
 * by fetchAndStageContext / buildSpecFromFaithfulCache / getBuildSpec so the
 * pipeline injects the design WITHOUT re-fetching or re-reading the staged file.
 */
export interface FigmaBuildSpecResult {
  spec: FigmaBuildSpec;
  /** Ready-to-inject markdown block (also staged at /app/.figma/DESIGN.md). */
  promptBlock: string;
}

/** In-container path of the staged human/model-readable design brief. */
export const FIGMA_DESIGN_DOC_CONTAINER_PATH = '/app/.figma/DESIGN.md';

export type DesignLocator = { fileUrl: string } | { fileKey: string; nodeId: string };

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG signature 0x89 'PNG'; IHDR width/height at byte offsets 16/20 (BE).
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function safeFileName(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'asset').slice(0, 40);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// ─── Minimal in-memory tar (POSIX ustar) builder ─────────────────────────────
// dockerode's putArchive takes a tar stream/Buffer. The staged payload is tiny
// (context JSON + a handful of assets), so an in-memory archive is simplest —
// no helper container needed because the warm container IS running.

export interface TarEntry {
  /** Path relative to the extraction root (e.g. ".figma/figma-context.json"). */
  path: string;
  /** Omitted → directory entry. */
  content?: Buffer;
}

function tarHeader(name: string, size: number, isDir: boolean): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, 'utf-8');
  buf.write((isDir ? 0o755 : 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'utf-8');
  buf.write('0000000\0', 108, 8, 'utf-8'); // uid 0 (root) — files are world-readable
  buf.write('0000000\0', 116, 8, 'utf-8'); // gid 0
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf-8');
  buf.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'utf-8');
  buf.write('        ', 148, 8, 'utf-8'); // checksum placeholder (spaces)
  buf.write(isDir ? '5' : '0', 156, 1, 'utf-8'); // typeflag
  buf.write('ustar\0', 257, 6, 'utf-8');
  buf.write('00', 263, 2, 'utf-8');
  let checksum = 0;
  for (const byte of buf) checksum += byte;
  buf.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf-8');
  return buf;
}

export function buildTarArchive(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const isDir = entry.content === undefined;
    const name = isDir && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
    const content = entry.content ?? Buffer.alloc(0);
    blocks.push(tarHeader(name, isDir ? 0 : content.length, isDir));
    if (!isDir && content.length > 0) {
      blocks.push(content);
      const remainder = content.length % 512;
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder));
    }
  }
  blocks.push(Buffer.alloc(1024)); // end-of-archive marker
  return Buffer.concat(blocks);
}

// ─── FigmaService ────────────────────────────────────────────────────────────

export class FigmaService {
  private readonly repo: FigmaRepository;
  private readonly client: FigmaClient;

  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    /** Required only for ingestion paths (asset re-hosting). */
    private readonly storage?: StorageService,
    /** Required only for fetchAndStageContext (container putArchive). */
    private readonly docker?: Dockerode,
  ) {
    this.repo = new FigmaRepository(db);
    this.client = new FigmaClient({
      apiBase: config.figma.apiBase,
      redis,
      log,
    });
  }

  /** True when FIGMA_CLIENT_ID + FIGMA_CLIENT_SECRET are both set. */
  isConfigured(): boolean {
    return Boolean(this.config.figma.clientId && this.config.figma.clientSecret);
  }

  /** Repository accessor for cheap existence checks (fail-fast paths). */
  getRepository(): FigmaRepository {
    return this.repo;
  }

  // ─── OAuth flow ────────────────────────────────────────────────────────────

  /**
   * Begin the Figma OAuth flow. Stores a single-use CSRF state (with the PKCE
   * code_verifier) in Redis for 10 minutes and returns the authorize URL.
   */
  async initiateConnection(userId: string): Promise<string> {
    if (!this.isConfigured()) {
      throw new FigmaNotConfiguredError();
    }
    if (!this.config.figma.tokenEncryptionKey) {
      throw new FigmaNotConfiguredError(
        'Figma token encryption key not configured (FIGMA_TOKEN_ENCRYPTION_KEY or GITHUB_TOKEN_ENCRYPTION_KEY).',
      );
    }

    const state = randomBytes(32).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    const payload: OAuthStatePayload = { userId, codeVerifier };
    await this.redis.setex(
      `figma:oauth:state:${state}`,
      OAUTH_STATE_TTL_SECONDS,
      JSON.stringify(payload),
    );

    const params = new URLSearchParams({
      client_id: this.config.figma.clientId,
      redirect_uri: this.config.figma.callbackUrl,
      scope: FIGMA_SCOPE,
      state,
      response_type: 'code',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return `${FIGMA_AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * Handle the OAuth redirect: validate the single-use state, exchange the
   * code (HTTP Basic clientId:clientSecret + PKCE verifier), encrypt + upsert
   * the tokens, and fetch the Figma user for figma_user_id/handle.
   */
  async handleCallback(code: string, state: string): Promise<{ userId: string }> {
    const storedValue = await this.redis.get(`figma:oauth:state:${state}`);
    if (!storedValue) {
      throw new FigmaOAuthStateError();
    }
    await this.redis.del(`figma:oauth:state:${state}`);

    let parsed: OAuthStatePayload;
    try {
      parsed = JSON.parse(storedValue) as OAuthStatePayload;
    } catch {
      throw new FigmaOAuthStateError();
    }
    if (!parsed.userId || !parsed.codeVerifier) {
      throw new FigmaOAuthStateError();
    }

    const tokenData = await this.oauthTokenRequest('/v1/oauth/token', {
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.figma.callbackUrl,
      code_verifier: parsed.codeVerifier,
    });

    // Best-effort profile fetch — the connection still saves without a handle.
    let figmaUserId: string | null =
      tokenData.user_id !== undefined ? String(tokenData.user_id) : null;
    let figmaHandle: string | null = null;
    try {
      const me = await this.client.getMe(tokenData.access_token);
      figmaUserId = me.id ?? figmaUserId;
      figmaHandle = me.handle ?? null;
    } catch (err) {
      this.log.warn({ err }, 'figma_me_fetch_failed_continuing');
    }

    const key = this.config.figma.tokenEncryptionKey;
    await this.repo.saveConnection({
      userId: parsed.userId,
      figmaUserId,
      figmaHandle,
      accessTokenEncrypted: encryptToken(tokenData.access_token, key),
      refreshTokenEncrypted: encryptToken(tokenData.refresh_token ?? '', key),
      expiresAt: new Date(Date.now() + tokenData.expires_in * 1000),
      scopes: FIGMA_SCOPE,
      status: 'active',
    });

    this.log.info({ userId: parsed.userId, figmaHandle }, 'figma_oauth_callback_completed');
    return { userId: parsed.userId };
  }

  /**
   * Decrypt the user's access token, refreshing it first when within 24h of
   * expiry. Throws FigmaNotConnectedError when there is no active connection.
   */
  async getValidAccessToken(userId: string): Promise<string> {
    const conn = await this.repo.getConnectionByUserId(userId);
    if (!conn || conn.status !== 'active') {
      throw new FigmaNotConnectedError();
    }
    const key = this.config.figma.tokenEncryptionKey;
    if (!key) {
      throw new FigmaNotConfiguredError(
        'Figma token encryption key not configured — cannot decrypt stored tokens.',
      );
    }

    const msToExpiry = conn.expiresAt.getTime() - Date.now();
    if (msToExpiry > REFRESH_WINDOW_MS) {
      return decryptToken(conn.accessTokenEncrypted, key);
    }

    // Refresh path. Figma may omit a new refresh_token — keep the old one.
    const oldRefreshToken = decryptToken(conn.refreshTokenEncrypted, key);
    if (!oldRefreshToken) {
      throw new FigmaNotConnectedError('Figma token expired and no refresh token is stored. Please reconnect Figma.');
    }
    let refreshed: FigmaOAuthTokenResponse;
    try {
      refreshed = await this.oauthTokenRequest('/v1/oauth/refresh', {
        refresh_token: oldRefreshToken,
      });
    } catch (err) {
      // Refresh rejected → only fail hard when the current token is ALREADY
      // dead; otherwise keep using it for the remaining window.
      if (msToExpiry > 0) {
        this.log.warn({ err, userId }, 'figma_token_refresh_failed_using_current');
        return decryptToken(conn.accessTokenEncrypted, key);
      }
      this.log.warn({ err, userId }, 'figma_token_refresh_failed_token_expired');
      throw new FigmaNotConnectedError('Figma access expired and refresh failed. Please reconnect Figma.');
    }

    const newRefreshToken = refreshed.refresh_token || oldRefreshToken;
    await this.repo.updateTokens(
      userId,
      encryptToken(refreshed.access_token, key),
      encryptToken(newRefreshToken, key),
      new Date(Date.now() + refreshed.expires_in * 1000),
    );
    this.log.info({ userId }, 'figma_token_refreshed');
    return refreshed.access_token;
  }

  /** Connection status for /figma/status. */
  async getStatus(userId: string): Promise<{ connected: boolean; figmaHandle: string | null }> {
    const conn = await this.repo.getConnectionByUserId(userId);
    return {
      connected: conn?.status === 'active',
      figmaHandle: conn?.figmaHandle ?? null,
    };
  }

  /** Remove the user's Figma connection. Idempotent. */
  async disconnect(userId: string): Promise<void> {
    const deleted = await this.repo.deleteConnection(userId);
    if (deleted) {
      this.log.info({ userId }, 'figma_disconnected');
    }
  }

  // ─── Design ingestion (Phase 1) ────────────────────────────────────────────

  /**
   * Full ingestion for /internal/figma/design and the pre-generation staging
   * path: fetch the node tree (depth ~8), render the reference frame PNG
   * (scale = clamp(4000/maxDim, 0.5, 2)), export + re-host assets
   * (content-hash dedup, skip single assets > 5MB, cap ~40), and distill via
   * figmaFileToDesignContext. Returns the FigmaContext JSON only — use
   * ingestDesign when the staged asset buffers are also needed.
   */
  async getDesignContext(
    userId: string,
    projectId: string,
    locator: DesignLocator,
  ): Promise<FigmaContext> {
    const { context } = await this.ingestDesign(userId, projectId, locator);
    return context;
  }

  /**
   * Like getDesignContext but ALSO returns the downloaded asset buffers
   * (reference.png + exported assets) so the staging path can tar them into
   * the container without re-downloading what it just uploaded.
   */
  async ingestDesign(
    userId: string,
    projectId: string,
    locator: DesignLocator,
  ): Promise<IngestedDesign> {
    if (!this.storage) {
      throw new Error('FigmaService: StorageService not wired — ingestion unavailable');
    }
    const { fileKey, nodeId } =
      'fileUrl' in locator ? parseFigmaUrl(locator.fileUrl) : locator;
    if (!fileKey || !nodeId) {
      throw new FigmaInvalidUrlError();
    }

    const token = await this.getValidAccessToken(userId);

    try {
      // 1. Node tree (depth ~8 — roomy enough for the skeleton + role signals).
      // geometry=paths adds vector fillGeometry for the position-faithful render.
      const raw = await this.client.getFileNodes(fileKey, [nodeId], token, {
        depth: NODES_FETCH_DEPTH,
        userKey: userId,
        geometry: 'paths',
      });
      const entry = raw.nodes[nodeId] ?? Object.values(raw.nodes)[0];
      if (!entry?.document) {
        throw new FigmaInvalidUrlError('Figma node not found in this file — paste a link to a specific frame.');
      }
      const root = entry.document;

      const keyPrefix = `figma/${userId}/${projectId}/${fileKey}/${nodeId.replace(/:/g, '-')}`;
      const files: StagedFile[] = [];

      // 2. Reference frame render (PNG, max dimension <= 4000px, <= ~4MB).
      // Figma accepts scale down to 0.01, so there is NO 0.5 floor — a frame
      // longer than 8000px must still render within the 4000px contract cap.
      const frameW = root.absoluteBoundingBox?.width ?? 1440;
      const frameH = root.absoluteBoundingBox?.height ?? 1024;
      let scale = clamp(REFERENCE_MAX_DIM / Math.max(frameW, frameH, 1), 0.01, 2);
      scale = Math.max(0.01, Math.round(scale * 100) / 100);
      const ingestWarnings: string[] = [];
      let reference: RenderedRefs['reference'];
      try {
        let refBuf = await this.renderAndDownload(fileKey, nodeId, token, userId, scale);
        if (refBuf && refBuf.length > REFERENCE_MAX_BYTES && scale > 0.01) {
          scale = Math.max(0.01, Math.round((scale / 2) * 100) / 100);
          refBuf = await this.renderAndDownload(fileKey, nodeId, token, userId, scale);
        }
        if (refBuf && refBuf.length > REFERENCE_MAX_BYTES) {
          // Still over the ~4MB cap after the halved-scale retry — the
          // contract caps the staged reference, so skip it rather than ship
          // an oversized file, and surface the degradation as a warning.
          this.log.warn(
            { fileKey, nodeId, bytes: refBuf.length, scale },
            'figma_reference_oversized_skipped',
          );
          ingestWarnings.push(
            'Reference image exceeded the 4MB limit even at reduced scale — proceeding without it.',
          );
          refBuf = null;
        }
        if (refBuf) {
          const dims = parsePngDimensions(refBuf);
          // Stage the reference PNG as a file FIRST — the engine reads it via
          // localPath (/app/.figma/assets/reference.png) for its multimodal
          // vision input, so the design image must survive even when re-hosting
          // to our S3 bucket fails (e.g. the bucket host is unreachable in local
          // dev). Re-hosting to a public URL is best-effort, for external display.
          files.push({ path: '.figma/assets/reference.png', buffer: refBuf });
          let url = '';
          try {
            const uploaded = await this.storage.uploadAssetBuffer(
              `${keyPrefix}/reference.png`,
              refBuf,
              'image/png',
              ASSET_URL_EXPIRES_SECONDS,
            );
            url = uploaded.url;
          } catch (upErr) {
            this.log.warn(
              { err: upErr, fileKey, nodeId },
              'figma_reference_rehost_failed_using_local',
            );
          }
          reference = {
            url,
            localPath: '.figma/assets/reference.png',
            width: dims?.width ?? Math.round(frameW * scale),
            height: dims?.height ?? Math.round(frameH * scale),
            scale,
          };
        }
      } catch (err) {
        // The reference render is an enhancement — ingestion proceeds without it.
        this.log.warn({ err, fileKey, nodeId }, 'figma_reference_render_failed_continuing');
      }

      // 3. Assets: icons (SVG renders) + image fills. Content-hash dedup,
      //    per-asset 5MB skip, ~40 asset cap.
      const candidates = collectAssetCandidates(root);
      const assets: FigmaAssetRef[] = [];
      const imageFillsMap: Record<string, string> = {};
      const seenHashes = new Map<string, FigmaAssetRef>();
      const usedNames = new Set<string>(['reference']);

      const uniqueAssetName = (base: string): string => {
        let name = base;
        let i = 2;
        while (usedNames.has(name)) name = `${base}-${i++}`;
        usedNames.add(name);
        return name;
      };

      // 3a. Icon SVG exports.
      if (candidates.icons.length > 0) {
        try {
          const rendered = await this.client.renderImages(
            fileKey,
            candidates.icons.map((i) => i.nodeId),
            token,
            { format: 'svg', userKey: userId },
          );
          for (const icon of candidates.icons) {
            if (assets.length >= ASSET_COUNT_CAP) break;
            const src = rendered.images[icon.nodeId];
            if (!src) continue;
            const asset = await this.downloadAndHostAsset({
              src, role: 'icon', id: icon.nodeId, name: icon.name, ext: 'svg',
              contentType: 'image/svg+xml', keyPrefix, seenHashes, files, uniqueAssetName,
            });
            if (asset) assets.push(asset);
          }
        } catch (err) {
          this.log.warn({ err, fileKey }, 'figma_icon_export_failed_continuing');
        }
      }

      // 3b. Image fills. Also capture imageRef → buffer for the faithful cache.
      const faithfulFills: Array<{ ref: string; buffer: Buffer }> = [];
      if (candidates.images.length > 0) {
        try {
          const fills = await this.client.getImageFills(fileKey, token, { userKey: userId });
          for (const image of candidates.images) {
            if (assets.length >= ASSET_COUNT_CAP) break;
            const src = fills.meta.images[image.imageRef];
            if (!src) continue;
            const asset = await this.downloadAndHostAsset({
              src, role: 'image', id: image.imageRef, name: image.name, ext: 'png',
              contentType: 'image/png', keyPrefix, seenHashes, files, uniqueAssetName,
            });
            if (asset) {
              assets.push(asset);
              // Served root-relative URL (not the external re-host) — this is the
              // src the generated markup must use.
              imageFillsMap[image.imageRef] = asset.localPath;
              // downloadAndHostAsset pushes exactly one staged file (the buffer).
              const staged = files[files.length - 1];
              if (staged?.buffer) faithfulFills.push({ ref: image.imageRef, buffer: staged.buffer });
            }
          }
        } catch (err) {
          this.log.warn({ err, fileKey }, 'figma_image_fills_failed_continuing');
        }
      }

      // Populate the faithful-render cache (raw geometry + fill buffers) so the
      // pipeline can inject a position-faithful page WITHOUT any further Figma
      // fetch — both on THIS generation (read in Phase 3) and future ones (which
      // then skip live staging entirely). Best-effort: never fails ingestion.
      const refBuffer = files.find((f) => f.path === '.figma/assets/reference.png')?.buffer;
      this.writeFaithfulCache(fileKey, nodeId, raw, faithfulFills, refBuffer);

      // 4. Distill. Only OUR re-hosted URLs enter the context.
      const renderedRefs: RenderedRefs = { assets };
      if (reference) renderedRefs.reference = reference;
      const context = figmaFileToDesignContext(raw, imageFillsMap, renderedRefs);
      context.source.fileKey = fileKey;
      context.source.nodeId = nodeId;
      if (ingestWarnings.length > 0) context.warnings.push(...ingestWarnings);

      return { context, files };
    } catch (err) {
      throw this.translateUpstream(err);
    }
  }

  /**
   * Stage the Figma design into a RUNNING warm container before the pipeline
   * execs: full ingestion, then a tar of
   *   .figma/figma-context.json
   *   .figma/DESIGN.md            (the enforcing design brief / prompt block)
   *   .figma/assets/reference.png + .figma/assets/<asset files>
   * pushed via dockerode putArchive at /app. Asset buffers come straight from
   * the ingestion (never re-downloaded). Throws on failure — the CALLER
   * decides to degrade (log + warn + continue without Figma).
   *
   * Returns the generation-ready {spec, promptBlock}: the pipeline inlines
   * `promptBlock` into buildAstraPrompt (the same text is staged as DESIGN.md),
   * so the model receives the design system + exact copy + multi-page plan
   * inline instead of just a pointer to figma-context.json.
   */
  async fetchAndStageContext(
    containerId: string,
    projectId: string,
    userId: string,
    fileKey: string,
    nodeId: string,
  ): Promise<FigmaBuildSpecResult> {
    if (!this.docker) {
      throw new Error('FigmaService: Dockerode not wired — staging unavailable');
    }
    const { context, files } = await this.ingestDesign(userId, projectId, { fileKey, nodeId });

    const spec = buildFigmaBuildSpec(context);
    const promptBlock = renderFigmaBuildSpecPrompt(spec, { staged: true });

    const entries: TarEntry[] = [
      { path: '.figma' },
      { path: '.figma/assets' },
      // Content assets stage under public/figma-assets/ so the site serves them by
      // a root-relative URL (see downloadAndHostAsset). Declare the dirs so the
      // extract creates them even before the starter template scaffolds /public.
      { path: 'public' },
      { path: 'public/figma-assets' },
      {
        path: '.figma/figma-context.json',
        content: Buffer.from(JSON.stringify(context, null, 2), 'utf-8'),
      },
      { path: '.figma/DESIGN.md', content: Buffer.from(promptBlock, 'utf-8') },
      ...files.map((f) => ({ path: f.path, content: f.buffer })),
    ];
    const archive = buildTarArchive(entries);

    // Resolve the logical warm-pool UUID to the real docker container via its
    // microdolphin.container_id label (getContainer(uuid) 404s — the rest of the
    // pipeline uses resolveSandboxContainer for exactly this reason).
    const sandbox = await resolveSandboxContainer(this.docker, containerId);
    await sandbox.putArchive(archive, { path: '/app' });
    this.log.info(
      {
        containerId,
        projectId,
        fileKey,
        nodeId,
        assetCount: files.length,
        contextBytes: JSON.stringify(context).length,
        pages: spec.pages.length,
        sections: spec.layout.length,
      },
      'figma_context_staged',
    );
    return { spec, promptBlock };
  }

  /**
   * Build the generation-ready {spec, promptBlock} for a design WITHOUT staging
   * it into a container — a clean, side-effect-free accessor for the prompt
   * builder and the internal proxy. Re-ingests from Figma (needs the user token).
   */
  async getBuildSpec(
    userId: string,
    projectId: string,
    locator: DesignLocator,
  ): Promise<FigmaBuildSpecResult> {
    const context = await this.getDesignContext(userId, projectId, locator);
    const spec = buildFigmaBuildSpec(context);
    return { spec, promptBlock: renderFigmaBuildSpecPrompt(spec, { staged: false }) };
  }

  /**
   * Build the {spec, promptBlock} from the LOCAL faithful cache (raw.json) with
   * NO Figma fetch — the counterpart to injectFaithfulPage for the prompt side.
   * When the faithful cache is present the pipeline skips live staging (no
   * ingest, no rate limit) and injects the pixel-faithful home page in Phase 3;
   * this still lets it inline the design system + multi-page plan so the INNER
   * pages inherit the design philosophy. Returns null when no cache exists.
   *
   * `homePreRendered` is set so the prompt tells the model the home page is
   * already the faithful render (build the shared shell + inner pages instead).
   */
  buildSpecFromFaithfulCache(fileKey: string, nodeId: string): FigmaBuildSpecResult | null {
    const rawPath = join(this.faithfulCacheDir(fileKey, nodeId), 'raw.json');
    if (!existsSync(rawPath)) return null;
    try {
      const raw = JSON.parse(readFileSync(rawPath, 'utf-8')) as FigmaFileNodesResponse;
      const entry = raw.nodes?.[nodeId] ?? (raw.nodes ? Object.values(raw.nodes)[0] : undefined);
      if (!entry?.document) return null;
      // No re-hosted asset/image URLs on the cache path (the faithful page
      // embeds fills as data-URIs); distill copy + tokens + page plan only.
      const context = figmaFileToDesignContext(raw, {}, {});
      context.source.fileKey = fileKey;
      context.source.nodeId = nodeId;
      const spec = buildFigmaBuildSpec(context);
      const promptBlock = renderFigmaBuildSpecPrompt(spec, { staged: false, homePreRendered: true });
      return { spec, promptBlock };
    } catch (err) {
      this.log.warn({ err, fileKey, nodeId }, 'figma_buildspec_from_cache_failed');
      return null;
    }
  }

  /**
   * Overwrite the generated app's home page with a POSITION-FAITHFUL render of
   * the Figma frame — the exact geometry the distilled context drops. Reads the
   * raw node tree + image-fill buffers from the local ingest cache (NO Figma
   * fetch), transpiles to a self-contained Next.js App Router page, and pushes
   * it into the running container's workspace (`<webDir>/src/app/*`). Returns
   * true when a faithful page was injected; false (no-op) when no cache exists,
   * so non-cached / non-Figma generations are unaffected.
   *
   * This is the high-fidelity production path: it runs deterministically inside
   * the pipeline, so the preview/artifact reproduce the design ~1:1 instead of
   * the ~85% semantic reconstruction.
   */
  /** Path to the cached raw-geometry tree for a frame (NO fetch). */
  private faithfulCacheDir(fileKey: string, nodeId: string): string {
    const cacheRoot = process.env.FIGMA_FAITHFUL_CACHE_DIR || '.figma-faithful-cache';
    return join(cacheRoot, `${fileKey}__${nodeId.replace(/:/g, '-')}`);
  }

  /** True when cached geometry exists for the frame — used to skip live staging. */
  hasFaithfulCache(fileKey: string, nodeId: string): boolean {
    return existsSync(join(this.faithfulCacheDir(fileKey, nodeId), 'raw.json'));
  }

  /**
   * Persist the raw geometry tree + image-fill buffers so injectFaithfulPage can
   * render the design with NO further Figma fetch. Best-effort: any failure is
   * logged and swallowed — ingestion/generation must never fail over the cache.
   */
  private writeFaithfulCache(
    fileKey: string,
    nodeId: string,
    raw: unknown,
    fills: Array<{ ref: string; buffer: Buffer }>,
    reference?: Buffer | undefined,
  ): void {
    try {
      const dir = this.faithfulCacheDir(fileKey, nodeId);
      mkdirSync(join(dir, 'fills'), { recursive: true });
      writeFileSync(join(dir, 'raw.json'), JSON.stringify(raw), 'utf-8');
      if (reference) writeFileSync(join(dir, 'reference.png'), reference);
      for (const f of fills) {
        if (f.ref && f.buffer) writeFileSync(join(dir, 'fills', `${f.ref}.png`), f.buffer);
      }
      this.log.info({ fileKey, nodeId, fills: fills.length }, 'figma_faithful_cache_written');
    } catch (err) {
      this.log.warn({ err, fileKey, nodeId }, 'figma_faithful_cache_write_failed');
    }
  }

  async injectFaithfulPage(
    containerId: string,
    fileKey: string,
    nodeId: string,
    webDir = '/app',
  ): Promise<boolean> {
    if (!this.docker) return false;
    const dir = this.faithfulCacheDir(fileKey, nodeId);
    const rawPath = join(dir, 'raw.json');
    if (!existsSync(rawPath)) return false;

    try {
      const raw = JSON.parse(readFileSync(rawPath, 'utf-8')) as FaithfulRawCache;
      const nodes = raw.nodes ?? {};
      const root = nodes[nodeId]?.document ?? Object.values(nodes)[0]?.document;
      if (!root) return false;

      // imageRef → data-URI from the cached fill buffers (filename = imageRef).
      const fillsDir = join(dir, 'fills');
      const imageMap = new Map<string, string>();
      if (existsSync(fillsDir)) {
        for (const f of readdirSync(fillsDir)) {
          if (!f.endsWith('.png')) continue;
          const ref = f.slice(0, -4);
          imageMap.set(ref, `data:image/png;base64,${readFileSync(join(fillsDir, f)).toString('base64')}`);
        }
      }

      const files = buildFaithfulNextFiles(root, imageMap);
      const base = webDir.replace(/\/$/, '');
      const entries: TarEntry[] = Object.entries(files).map(([rel, content]) => ({
        path: `${base.replace(/^\//, '')}/${rel}`,
        content: Buffer.from(content, 'utf-8'),
      }));
      const archive = buildTarArchive(entries);
      const sandbox = await resolveSandboxContainer(this.docker, containerId);
      // Extract at filesystem root — entry paths are absolute-from-root
      // (e.g. "app/src/app/page.tsx" for webDir "/app").
      await sandbox.putArchive(archive, { path: '/' });
      this.log.info(
        { containerId, fileKey, nodeId, files: Object.keys(files).length },
        'figma_faithful_page_injected',
      );
      return true;
    } catch (err) {
      this.log.warn({ err, containerId, fileKey, nodeId }, 'figma_faithful_inject_failed');
      return false;
    }
  }

  /** Distilled subtree for /internal/figma/node (fetch-on-demand hydration). */
  async getNodeSubtree(
    userId: string,
    fileKey: string,
    nodeId: string,
    include?: FigmaNodeInclude[] | undefined,
  ): Promise<FigmaIrNode> {
    const token = await this.getValidAccessToken(userId);
    try {
      const raw = await this.client.getFileNodes(fileKey, [nodeId], token, {
        depth: NODES_FETCH_DEPTH,
        userKey: userId,
      });
      const entry = raw.nodes[nodeId] ?? Object.values(raw.nodes)[0];
      if (!entry?.document) {
        throw new FigmaInvalidUrlError('Figma node not found in this file.');
      }
      return distillSubtree(entry.document, include);
    } catch (err) {
      throw this.translateUpstream(err);
    }
  }

  /**
   * Verify a Figma node URL for the composer's "Figma → website" flow.
   *
   * Parses the URL (→ 400 on a malformed link), confirms the user's Figma
   * connection can actually READ the node (→ 422 when not connected, 404-shaped
   * `FigmaInvalidUrlError` when the node isn't in the file / not accessible),
   * and returns the frame name plus a thumbnail URL. The thumbnail is Figma's
   * own CDN render URL — returned verbatim (NOT re-hosted) so it works in envs
   * where the asset store is unreachable; it is a short-lived presigned link the
   * browser can display directly. Thumbnail is best-effort: a render failure
   * still returns a successful verification (name only).
   */
  async verifyNodeUrl(
    userId: string,
    url: string,
  ): Promise<{ fileKey: string; nodeId: string; frameName: string; thumbnailUrl: string }> {
    const { fileKey, nodeId } = parseFigmaUrl(url);
    const token = await this.getValidAccessToken(userId);

    let entry;
    try {
      const raw = await this.client.getFileNodes(fileKey, [nodeId], token, {
        depth: 1,
        userKey: userId,
      });
      entry = raw.nodes[nodeId] ?? Object.values(raw.nodes)[0];
    } catch (err) {
      throw this.translateUpstream(err);
    }
    if (!entry?.document) {
      throw new FigmaInvalidUrlError('Figma node not found or not accessible in this file.');
    }
    const frameName = entry.document.name ?? '';

    let thumbnailUrl = '';
    try {
      const rendered = await this.client.renderImages(fileKey, [nodeId], token, {
        format: 'png',
        scale: 1,
        userKey: userId,
      });
      thumbnailUrl = rendered.images[nodeId] ?? '';
    } catch {
      // best-effort — a missing thumbnail does not invalidate the node.
    }

    return { fileKey, nodeId, frameName, thumbnailUrl };
  }

  /** Re-hosted PNG render of a node for /internal/figma/image. */
  async renderNodeImage(
    userId: string,
    projectId: string,
    fileKey: string,
    nodeId: string,
    scale = 2,
  ): Promise<{ url: string; width: number; height: number }> {
    if (!this.storage) {
      throw new Error('FigmaService: StorageService not wired — image hosting unavailable');
    }
    const token = await this.getValidAccessToken(userId);
    try {
      const buf = await this.renderAndDownload(fileKey, nodeId, token, userId, clamp(scale, 0.01, 4));
      if (!buf) {
        throw new FigmaInvalidUrlError('Figma could not render this node.');
      }
      const dims = parsePngDimensions(buf);
      const key = `figma/${userId}/${projectId}/${fileKey}/renders/node-${nodeId.replace(/:/g, '-')}.png`;
      const uploaded = await this.storage.uploadAssetBuffer(key, buf, 'image/png', ASSET_URL_EXPIRES_SECONDS);
      return { url: uploaded.url, width: dims?.width ?? 0, height: dims?.height ?? 0 };
    } catch (err) {
      throw this.translateUpstream(err);
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /** Render one node to PNG and download it. Returns null when Figma has no render. */
  private async renderAndDownload(
    fileKey: string,
    nodeId: string,
    token: string,
    userKey: string,
    scale: number,
  ): Promise<Buffer | null> {
    const rendered = await this.client.renderImages(fileKey, [nodeId], token, {
      format: 'png',
      scale,
      userKey,
    });
    const src = rendered.images[nodeId];
    if (!src) return null;
    return this.client.downloadBinary(src, DOWNLOAD_HARD_CAP_BYTES);
  }

  /**
   * Download one asset, dedup by content hash, skip > 5MB, re-host via
   * StorageService, and record the staged buffer. Returns null on skip.
   */
  private async downloadAndHostAsset(args: {
    src: string;
    role: 'icon' | 'image';
    id: string;
    name: string;
    ext: 'svg' | 'png';
    contentType: string;
    keyPrefix: string;
    seenHashes: Map<string, FigmaAssetRef>;
    files: StagedFile[];
    uniqueAssetName: (base: string) => string;
  }): Promise<FigmaAssetRef | null> {
    let buf: Buffer;
    try {
      buf = await this.client.downloadBinary(args.src, ASSET_MAX_BYTES);
    } catch (err) {
      this.log.warn({ err, assetId: args.id }, 'figma_asset_download_skipped');
      return null;
    }
    if (buf.length > ASSET_MAX_BYTES) return null;

    // Content-hash dedup: identical bytes re-host once and share the URL.
    const hash = createHash('sha1').update(buf).digest('hex').slice(0, 8);
    const existing = args.seenHashes.get(hash);
    if (existing) {
      return { ...existing, id: args.id, name: args.name, role: args.role };
    }

    const fileName = `${args.uniqueAssetName(safeFileName(args.name))}-${hash}.${args.ext}`;
    // Stage the asset INTO the project's public/ dir and reference it by a
    // ROOT-RELATIVE URL (/figma-assets/<file>). This is the durable, host-
    // independent path: `next dev` serves /public statically, and public/ (unlike
    // .figma/) survives the artifact zip AND the volume dehydrate, so the images
    // load identically in local dev and on the VPS. The old `.figma/assets/<file>`
    // path 404'd in the preview because Next never serves a dot-directory, and the
    // Supabase re-host below is unreachable in local dev (and expiring/fragile in
    // prod) — so the SITE must not depend on it.
    const stagePath = `public/figma-assets/${fileName}`;
    const servedUrl = `/figma-assets/${fileName}`;
    // Re-host to our S3 is best-effort, for EXTERNAL display only (never the src
    // the generated site uses). In self-hosted / local dev the S3 client throws —
    // swallow it; the served path already makes the asset self-contained.
    let externalUrl = '';
    try {
      const uploaded = await this.storage!.uploadAssetBuffer(
        `${args.keyPrefix}/assets/${fileName}`,
        buf,
        args.contentType,
        ASSET_URL_EXPIRES_SECONDS,
      );
      externalUrl = uploaded.url;
    } catch (err) {
      this.log.warn({ err, assetId: args.id }, 'figma_asset_rehost_failed_using_served_path');
    }
    const dims = args.ext === 'png' ? parsePngDimensions(buf) : null;
    const asset: FigmaAssetRef = {
      id: args.id,
      role: args.role,
      name: args.name,
      type: args.ext,
      // `url` = best-effort external; `localPath` = the served URL the markup uses
      // (the transform maps + build spec resolve image src from localPath first).
      url: externalUrl || servedUrl,
      localPath: servedUrl,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
    args.seenHashes.set(hash, asset);
    args.files.push({ path: stagePath, buffer: buf });
    return asset;
  }

  /** Map raw upstream failures onto the typed error contract. */
  private translateUpstream(err: unknown): unknown {
    if (err instanceof FigmaUpstreamError && (err.status === 401 || err.status === 403)) {
      // Token revoked / scope lost — same UX as "not connected".
      return new FigmaNotConnectedError('Figma access was revoked. Please reconnect Figma.');
    }
    return err;
  }

  /** POST to a Figma OAuth endpoint with HTTP Basic clientId:clientSecret. */
  private async oauthTokenRequest(
    path: string,
    form: Record<string, string>,
  ): Promise<FigmaOAuthTokenResponse> {
    const basic = Buffer.from(
      `${this.config.figma.clientId}:${this.config.figma.clientSecret}`,
    ).toString('base64');

    const response = await fetch(`${this.config.figma.apiBase}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
      // A hung token exchange must fail fast (undici defaults allow ~300s).
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });

    const data = (await response.json().catch(() => ({}))) as FigmaOAuthTokenResponse;
    if (!response.ok || data.error || !data.access_token) {
      // Never log the request body — it contains the refresh token / code.
      throw new Error(
        `Figma OAuth error (${response.status}): ${data.message ?? data.error ?? 'token exchange failed'}`,
      );
    }
    return data;
  }
}
