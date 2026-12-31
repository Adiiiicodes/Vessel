/**
 * The images attached to the message being composed. (T107.)
 *
 * WHY THIS OWNS ITS OWN DATA. The obvious design is for the attach button to
 * put ids in the agent store and the send action to post them with the turn.
 * This does not do that, and the reason is a property of the API rather than of
 * this file: an upload is scoped to a THREAD the moment it is made, and
 * `POST /threads/:id/turns` adopts the thread's not-yet-consumed uploads when
 * the request names none. So the pending set already lives somewhere both
 * halves can see — the server — and the strip below is a VIEW of it rather than
 * a second copy that has to be kept in step with one.
 *
 * That is what makes the composer's edit one line. It also makes the behaviour
 * honest in the case a client-side list cannot survive: a reload, a second tab,
 * or a send that failed. Whatever is drawn here is exactly what the next turn
 * will carry, because it is the same query.
 *
 * WHY THE THUMBNAILS ARE FETCHED RATHER THAN `<img src>`. `GET /attachments/:id`
 * is Bearer-authenticated — the bytes are membership-scoped and a browser cannot
 * put a header on an `<img>` — so each one is fetched and turned into an object
 * URL, which is revoked on unmount. A spinner stands in until the bytes land;
 * previewing the local `File` instead would be faster by one round trip and
 * would draw a thumbnail for an upload that was about to be refused.
 */

'use client';

import { useEffect, useRef, useState } from 'react';

import { ImagePlus, Loader2, X } from 'lucide-react';

import { getToken } from '@/lib/api-client';
import { API_BASE_URL } from '@/lib/constants';
import { useAgentStore } from '@/stores/agent';

/** Mirrors ALLOWED_ATTACHMENT_CONTENT_TYPES on the API. */
const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';

/** Mirrors MAX_ATTACHMENTS_PER_GENERATION. The server is the authority; this
 *  only stops the picker offering a batch it already knows will be refused. */
const MAX_PENDING = 5;

interface PendingAttachment {
  id: string;
  contentType: string;
  bytes: number;
  url: string;
}

/** An authenticated fetch. Deliberately NOT `api-client`'s helper: that one
 *  forces `Content-Type: application/json`, which a multipart POST must not
 *  send, and parses every response as JSON, which an image is not. */
function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function listPending(threadId: string): Promise<PendingAttachment[]> {
  const res = await fetch(`${API_BASE_URL}/threads/${threadId}/attachments`, {
    credentials: 'include',
    headers: authHeaders(),
  });
  if (!res.ok) return [];
  const body = (await res.json()) as { items?: PendingAttachment[] };
  return body.items ?? [];
}

async function uploadFiles(threadId: string, files: File[]): Promise<string | null> {
  const form = new FormData();
  for (const file of files) form.append('files', file, file.name);
  const res = await fetch(`${API_BASE_URL}/threads/${threadId}/attachments`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders(),
    body: form,
  });
  if (res.ok) return null;
  // The API answers `{error:{code,message}}` for every refusal it can name —
  // the type, the size, the count, the quota — and the message is the part a
  // person can act on.
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  return body?.error?.message ?? `Upload failed (HTTP ${res.status})`;
}

/** Fetch one attachment's bytes as an object URL, or null if it has gone. */
async function thumbnailUrl(id: string): Promise<string | null> {
  const res = await fetch(`${API_BASE_URL}/attachments/${id}`, {
    credentials: 'include',
    headers: authHeaders(),
  });
  if (!res.ok) return null;
  return URL.createObjectURL(await res.blob());
}

export function AgentAttachments(): React.ReactElement | null {
  const threadId = useAgentStore((s) => s.activeThreadId);
  // A new run means the turn has consumed whatever was pending. Re-reading on
  // this rather than clearing optimistically keeps one source of truth: if the
  // send failed, the images are still attached and still drawn.
  const activeRunId = useAgentStore((s) => s.activeRunId);

  const [items, setItems] = useState<PendingAttachment[]>([]);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * Bumped by anything that changes the pending set. The list is never edited
   * in place: an upload or a removal asks the server again, so what is drawn is
   * always the set the next turn will actually carry.
   */
  const [reloadToken, setReloadToken] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  /** Object URLs this component minted, so it can revoke exactly those. */
  const minted = useRef<string[]>([]);
  /** Ids a thumbnail fetch has already been started for. */
  const requested = useRef<Set<string>>(new Set());

  // ONE effect, one async body, no synchronous setState: every path here awaits
  // before it writes, so a render cannot cascade out of this.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next = threadId ? await listPending(threadId) : [];
      if (!cancelled) setItems(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [threadId, activeRunId, reloadToken]);

  // Thumbnails, one fetch per id, once — `requested` is a ref rather than
  // derived from `previews`, so an effect keyed on the previews it writes
  // cannot loop.
  useEffect(() => {
    let cancelled = false;
    for (const item of items) {
      if (requested.current.has(item.id)) continue;
      requested.current.add(item.id);
      void thumbnailUrl(item.id).then((url) => {
        if (!url) return;
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        minted.current.push(url);
        setPreviews((current) => ({ ...current, [item.id]: url }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [items]);

  useEffect(
    () => () => {
      for (const url of minted.current) URL.revokeObjectURL(url);
      minted.current = [];
    },
    [],
  );

  const onPick = async (fileList: FileList | null): Promise<void> => {
    if (!threadId || !fileList || fileList.length === 0) return;
    setBusy(true);
    setError(null);
    const message = await uploadFiles(threadId, Array.from(fileList)).catch(
      () => 'The upload failed, so check your connection.',
    );
    setError(message);
    setBusy(false);
    setReloadToken((n) => n + 1);
  };

  const remove = async (id: string): Promise<void> => {
    await fetch(`${API_BASE_URL}/attachments/${id}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: authHeaders(),
    }).catch(() => undefined);
    setError(null);
    setReloadToken((n) => n + 1);
  };

  if (!threadId) return null;

  return (
    // Laid out by the composer, in the row under the prompt: it takes the room
    // the send button leaves.
    <div className="min-w-0 flex-1" data-testid="agent-attachments">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="agent-attach"
          aria-label="Attach an image"
          title="Attach an image"
          disabled={busy || items.length >= MAX_PENDING}
          onClick={() => picker.current?.click()}
          className="icon-btn"
        >
          {busy ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <ImagePlus className="size-4" aria-hidden="true" />
          )}
        </button>

        <input
          ref={picker}
          type="file"
          accept={ACCEPT}
          multiple
          className="hidden"
          data-testid="agent-attach-input"
          onChange={(event) => {
            void onPick(event.target.files);
            // Clear it, or picking the SAME file twice in a row fires no change
            // event and the second attach silently does nothing.
            event.target.value = '';
          }}
        />

        {items.map((item) => (
          <span
            key={item.id}
            data-testid="agent-attachment"
            className="group relative size-7 overflow-hidden rounded-lg"
          >
            {previews[item.id] ? (
              /* An object URL from an authenticated fetch — next/image cannot
                 carry the Bearer these bytes are gated on. */
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previews[item.id]} alt="Attached image" className="size-full object-cover" />
            ) : (
              <span className="flex size-full items-center justify-center bg-vessel-raised">
                <Loader2 className="size-3 animate-spin text-vessel-muted" aria-hidden="true" />
              </span>
            )}
            {/* A scrim over the thumbnail, in the theme's own ink so the cross
                reads on it in both themes. Shown on hover and on focus: a
                control only a pointer can find is not one for a keyboard. The
                ring is inset because the thumbnail clips anything outside it. */}
            <button
              type="button"
              aria-label="Remove this image"
              title="Remove"
              onClick={() => void remove(item.id)}
              className={`absolute inset-0 flex items-center justify-center rounded-lg bg-vessel-bg-deep/80
                          text-vessel-text opacity-0 outline-none transition-opacity
                          focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset
                          focus-visible:ring-vessel-accent group-hover:opacity-100`}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </span>
        ))}

        {items.length > 0 && (
          <span className="text-[0.6875rem] tabular-nums text-vessel-muted">
            {items.length === 1 ? '1 image attached' : `${items.length} images attached`}
          </span>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-1 text-xs text-vessel-danger">
          {error}
        </p>
      )}
    </div>
  );
}
