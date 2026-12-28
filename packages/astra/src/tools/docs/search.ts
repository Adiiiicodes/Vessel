// Offline docs bundle (21-phase3-design.md batch B, C5): load sandbox-base/docs (MANIFEST.json + markdown files) and rank sections for a query.
// In-process on purpose: ToolProviderDeps carries no ripgrep path and the bundle is a few MB, so one read at first use is cheaper than a spawn
// per query and behaves the same on every platform. Ranking: terms weighted by rarity across sections, heading hits x8, path hits x4, body hits
// (capped), a bonus when every term is present.
import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface BundleFile {
  path: string;
  bytes: number;
  library: string;
  source: string;
  licence: string;
}
export interface BundleLibrary {
  id: string;
  name: string;
  version: string;
  licence: string;
}
export interface Manifest {
  libraries: BundleLibrary[];
  files: BundleFile[];
}

export interface Section {
  /** bundle-relative path */
  file: string;
  library: string;
  /** nearest heading (empty before the first one) */
  heading: string;
  /** 1-based line of the heading */
  line: number;
  text: string;
  lower: string;
}
export interface Hit {
  section: Section;
  score: number;
  snippet: string;
}

export const DEFAULT_DOCS_DIR = '/opt/docs';

/** the manifest of a bundle at `dir`, or undefined when there is none (flag on, image without a bundle: the tool is simply absent) */
export function readManifest(dir: string): Manifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8')) as Partial<Manifest>;
    return Array.isArray(parsed.libraries) && Array.isArray(parsed.files) && parsed.files.length > 0 ? (parsed as Manifest) : undefined;
  } catch {
    return undefined;
  }
}

const ALIASES: Record<string, string> = {
  'next.js': 'next',
  nextjs: 'next',
  r3f: 'react-three-fiber',
  fiber: 'react-three-fiber',
  'framer-motion': 'motion',
  'motion/react': 'motion',
  'expo-router': 'expo',
  'react-dom': 'react',
  'shadcn/ui': 'shadcn',
  'shadcn-ui': 'shadcn',
  'drizzle-orm': 'drizzle',
  neon: 'neon-serverless',
  '@neondatabase/serverless': 'neon-serverless',
  'class-variance-authority': 'cva',
  rhf: 'react-hook-form',
  rn: 'react-native',
};

export const normalizeLibrary = (value: string): string => {
  const v = value.trim().toLowerCase().replace(/^@[^/]+\//, '');
  return ALIASES[value.trim().toLowerCase()] ?? ALIASES[v] ?? v;
};

const tokens = (query: string): string[] => [...new Set(query.toLowerCase().split(/[^a-z0-9_$]+/).filter((t) => t.length >= 2))].slice(0, 12);

function split(file: BundleFile, text: string): Section[] {
  const out: Section[] = [];
  let heading = '';
  let line = 1;
  let startLine = 1;
  let buf: string[] = [];
  let fenced = false;
  const flush = (): void => {
    const body = buf.join('\n');
    if (body.trim()) out.push({ file: file.path, library: file.library, heading, line: startLine, text: body, lower: body.toLowerCase() });
  };
  for (const raw of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) fenced = !fenced;
    const h = !fenced && /^#{1,4}\s+(.+?)\s*#*$/.exec(raw);
    if (h) {
      flush();
      heading = h[1] as string;
      startLine = line;
      buf = [raw];
    } else buf.push(raw);
    line++;
  }
  flush();
  return out;
}

export class DocsBundle {
  private sections: Section[] | undefined;
  constructor(
    readonly dir: string,
    readonly manifest: Manifest,
  ) {}

  libraryIds(): string[] {
    return this.manifest.libraries.map((l) => l.id);
  }

  private load(): Section[] {
    if (!this.sections) {
      this.sections = [];
      for (const file of this.manifest.files) {
        try {
          this.sections.push(...split(file, readFileSync(path.join(this.dir, file.path), 'utf8')));
        } catch {
          /* a file the manifest names but the image lost: skip it, the manifest test is what catches that */
        }
      }
    }
    return this.sections;
  }

  search(query: string, options: { library?: string | undefined; maxResults?: number | undefined } = {}): Hit[] {
    const terms = tokens(query);
    if (terms.length === 0) return [];
    const lib = options.library ? normalizeLibrary(options.library) : undefined;
    const pool = this.load().filter((s) => !lib || s.library === lib);
    const df = terms.map((t) => pool.reduce((n, s) => n + (s.lower.includes(t) || s.heading.toLowerCase().includes(t) ? 1 : 0), 0));
    const weight = df.map((d) => Math.log(1 + pool.length / (1 + d)));
    const hits: Hit[] = [];
    for (const section of pool) {
      const heading = section.heading.toLowerCase();
      const file = section.file.toLowerCase();
      let score = 0;
      let present = 0;
      terms.forEach((term, i) => {
        const inHeading = heading.includes(term);
        const inPath = file.includes(term);
        let count = 0;
        for (let at = section.lower.indexOf(term); at !== -1 && count < 6; at = section.lower.indexOf(term, at + term.length)) count++;
        if (inHeading || inPath || count) present++;
        score += (weight[i] as number) * ((inHeading ? 8 : 0) + (inPath ? 4 : 0) + Math.min(count, 5));
      });
      if (score === 0) continue;
      if (present === terms.length && terms.length > 1) score *= 1.5;
      hits.push({ section, score, snippet: snippetOf(section, terms) });
    }
    hits.sort((a, b) => b.score - a.score || (a.section.file < b.section.file ? -1 : a.section.file > b.section.file ? 1 : a.section.line - b.section.line));
    return hits.slice(0, Math.max(1, Math.min(10, Math.floor(options.maxResults ?? 5))));
  }
}

/** the first body line that mentions a term, with its neighbour, cut to 240 chars */
function snippetOf(section: Section, terms: string[]): string {
  const lines = section.text.split('\n');
  const at = lines.findIndex((l, i) => i > 0 && terms.some((t) => l.toLowerCase().includes(t)));
  const pick = at === -1 ? lines.slice(1, 3) : lines.slice(at, at + 2);
  const text = pick.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

export function openBundle(dir: string): DocsBundle | undefined {
  const manifest = readManifest(dir);
  return manifest ? new DocsBundle(dir, manifest) : undefined;
}
