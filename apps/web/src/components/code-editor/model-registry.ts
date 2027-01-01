/**
 * One Monaco text model per open file, for the lifetime of the tab.
 *
 * AN EARLIER VERSION HAD ONE MODEL AND CALLED `setValue` ON IT. Opening a file replaced
 * the text of the single editor model, which threw away the undo stack, the
 * folding state and every marker belonging to the file you were leaving, and
 * meant `setModelLanguage` had to be called by hand on every open (it was, in
 * an inline extension map, in the page's `file:content` handler). Two files
 * could not be open at once because there was nowhere to put the second one.
 *
 * A model is keyed by its URI — `file:///app/<path>` — because that is what
 * Monaco keys its own registry by, and because the URI is what its TypeScript
 * worker uses to resolve a relative import between two open files. A model
 * created with `Uri.file('/app/src/a.ts')` can `import './b'` and find
 * `/app/src/b.ts`; a model created with no URI cannot see anything.
 *
 * Disposal is not optional. A Monaco model holds tokenizer state, a worker-side
 * mirror and its whole undo history; dropping the reference does not free any of
 * it. `reconcile()` is the one place that decides which models should exist —
 * driven by the store's open-file list — so a tab closed by a click, by a
 * `file:deleted` broadcast or by a rename all free the same way.
 */

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';

/** Where a workspace path lives inside the editor's virtual filesystem. */
const MODEL_ROOT = '/app/';

/** path → model, for the models this registry created. */
const models = new Map<string, monaco.editor.ITextModel>();

export function modelUriFor(namespace: Monaco, path: string): monaco.Uri {
  return namespace.Uri.file(`${MODEL_ROOT}${path.replace(/^\/+/, '')}`);
}

/**
 * The model for `path`, created if this is the first time it has been opened.
 *
 * `monaco.editor.getModel(uri)` is consulted first because Monaco's registry
 * outlives ours across a hot reload, and `createModel` with a URI that already
 * has a model throws rather than returning the existing one.
 */
export function acquireModel(
  namespace: Monaco,
  path: string,
  content: string,
  language: string,
): monaco.editor.ITextModel {
  const existing = models.get(path);
  if (existing && !existing.isDisposed()) return existing;

  const uri = modelUriFor(namespace, path);
  const adopted = namespace.editor.getModel(uri);
  const model =
    adopted && !adopted.isDisposed()
      ? adopted
      : namespace.editor.createModel(content, language, uri);

  models.set(path, model);
  return model;
}

export function getModel(path: string | null): monaco.editor.ITextModel | undefined {
  if (!path) return undefined;
  const model = models.get(path);
  return model && !model.isDisposed() ? model : undefined;
}

/** The live text of an open file — what a save sends and the AI panel reads. */
export function getModelValue(path: string | null): string | undefined {
  return getModel(path)?.getValue();
}

export function disposeModel(path: string): void {
  const model = models.get(path);
  models.delete(path);
  if (model && !model.isDisposed()) model.dispose();
}

/**
 * Dispose every model whose file is no longer open.
 *
 * Called with the store's open-file paths, so it covers closing a tab, a
 * `file:deleted` broadcast and the far side of a rename (a renamed file gets a
 * new URI and therefore a new model — its undo history does not survive, which
 * is the cost of keying models by path).
 */
export function reconcile(openPaths: readonly string[]): string[] {
  const keep = new Set(openPaths);
  const disposed: string[] = [];
  for (const path of [...models.keys()]) {
    if (keep.has(path)) continue;
    disposeModel(path);
    disposed.push(path);
  }
  return disposed;
}

/** Is this model one of ours, or one somebody else made? */
export function isManaged(model: monaco.editor.ITextModel): boolean {
  for (const candidate of models.values()) if (candidate === model) return true;
  return false;
}

/** Tear the whole registry down — the editor is going away. */
export function disposeAll(): void {
  for (const path of [...models.keys()]) disposeModel(path);
}

/**
 * How many editors are mounted against this registry.
 *
 * T086 put a second `<CodeEditor/>` on the screen, and the unmount of the first
 * one used to call `disposeAll()`. Collapsing a split therefore destroyed every
 * model the SURVIVING group was still showing — its text, its undo stack, its
 * markers — because the leaving editor had no way to know it was not the last.
 * A retain count is the smallest thing that answers that question.
 */
let mounted = 0;

export function retainRegistry(): void {
  mounted += 1;
}

/** Drop one editor's claim. The models go only when the last one lets go. */
export function releaseRegistry(): void {
  mounted = Math.max(0, mounted - 1);
  if (mounted === 0) disposeAll();
}

/** How many models are alive. Exists so a test can assert a leak. */
export function modelCount(): number {
  return models.size;
}
