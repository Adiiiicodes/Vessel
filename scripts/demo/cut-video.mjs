// Cuts the recorded take into the demo video using marks.json. One ffmpeg pass per clip, then concat.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';

// Usage: node scripts/demo/cut-video.mjs [out.mp4]   (after record-take and record-outro; needs ffmpeg)
const ROOT = new URL('../..', import.meta.url).pathname;
const S = `${ROOT}docs/assets/raw-demo`;
const GEIST = execFileSync('find', [`${ROOT}node_modules/.pnpm`, '-path', '*geist/dist/fonts/geist-sans', '-type', 'd'], { encoding: 'utf8' }).split('\n')[0];
const TAKE = process.env.TAKE_DIR ?? `${S}/take`;
const CLIPS = `${S}/clips`;
const OUTFILE = process.argv[2] ?? `${ROOT}docs/assets/vessel-demo.mp4`;
const SRC = `${TAKE}/${readdirSync(TAKE).find((f) => f.endsWith('.webm'))}`;
const m = JSON.parse(readFileSync(`${TAKE}/marks.json`, 'utf8'));
const FONT = `${GEIST}/Geist-SemiBold.ttf`, BOLD = `${GEIST}/Geist-Bold.ttf`, REG = `${GEIST}/Geist-Regular.ttf`;
const W = 1920, H = 1200, FPS = 30;
mkdirSync(CLIPS, { recursive: true });

// [from, to, speed | {fit: seconds}, caption]
const seg = (from, to, speed, caption, src = SRC) => ({ from, to, speed, caption, src });
const OUTRO = `${S}/outro`;
const OSRC = `${OUTRO}/${readdirSync(OUTRO).find((f) => f.endsWith('.webm'))}`;
const o = JSON.parse(readFileSync(`${OUTRO}/marks.json`, 'utf8'));
const mid = (a, b) => (a + b) / 2;
const plan = [
  seg(m.landing, m.login, 1, 'Vessel is a browser IDE where an agent builds your app inside its own container'),
  seg(m.login, m.dashboard + 0.5, 1.5, 'Every account gets its own workspaces, metered against a credit wallet'),
  seg(m.dashboard + 0.5, m.dialog, 1, 'Start from a template, import a GitHub repo, or just describe what you want'),
  seg(m.dialog, m.create + 0.5, 1, 'Describe a small app in plain English'),
  seg(m.create + 0.5, m.agent_start - 3, { fit: 7 }, 'Vessel picks a starter template, provisions a container and starts the dev server'),
  seg(m.agent_start - 3, mid(m.agent_start, m.brief_done), { fit: 9 }, 'The agent plans, writes files, and must pass a typecheck before it may stop'),
  seg(mid(m.agent_start, m.brief_done), m.brief_done, { fit: 7 }, "It never sees the model key: calls go through a metered gateway with a spend cap"),
  seg(m.brief_done, m.preview_start_click, 1, 'Each turn ends with the files it changed and the result of its checks'),
  seg(m.preview_start_click, m.editor, 1, 'The app is already running in the live preview'),
  seg(m.editor, m.terminal, 1, 'A full workbench: Monaco, search, source control…'),
  seg(m.terminal, m.followup, 1, '…and a terminal in the same container the agent used'),
  seg(m.followup, m.followup_sent + 1, 1.5, 'Follow-ups edit the existing project instead of starting over'),
  seg(m.followup_sent + 1, m.followup_done, { fit: 10 }, 'The agent reads its own code, edits it, and checks its work again'),
  seg(m.followup_done, m.followup_done + 5, 1, 'Done: one file changed, and its checks pass'),
  seg(o.code, o.timer, 1, 'The break it added: when focus ends, a 5-minute break starts', OSRC),
  seg(o.timer, o.end, 1, 'Describe it, watch it get built, then keep working on it yourself', OSRC),
];

const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
let n = 0;
const files = [];
function text(file, t) { writeFileSync(file, t); return esc(file); }
function run(args) { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' }); }
const enc = ['-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS)];

function card(title, sub, dur) {
  const f = `${CLIPS}/${String(n++).padStart(2, '0')}.mp4`;
  const tt = text(`${CLIPS}/t${n}.txt`, title), st = text(`${CLIPS}/s${n}.txt`, sub);
  run(['-f', 'lavfi', '-i', `color=c=0x0f1714:s=${W}x${H}:d=${dur}:r=${FPS}`, '-vf',
    `drawtext=fontfile=${esc(BOLD)}:textfile=${tt}:fontsize=120:fontcolor=white:x=(w-tw)/2:y=h/2-130,` +
    `drawtext=fontfile=${esc(REG)}:textfile=${st}:fontsize=44:fontcolor=0xb8c4bf:x=(w-tw)/2:y=h/2+40,` +
    `fade=in:st=0:d=0.5,fade=out:st=${dur - 0.5}:d=0.5`, ...enc, f]);
  files.push(f);
}

card('Vessel', 'Describe an app. Watch an agent build it.', 3.5);
for (const s of plan) {
  const dur = s.to - s.from;
  if (!(dur > 0.3)) { console.log('skip', s.caption, dur); continue; }
  const speed = typeof s.speed === 'object' ? Math.max(1, dur / s.speed.fit) : s.speed;
  const f = `${CLIPS}/${String(n++).padStart(2, '0')}.mp4`;
  const ct = text(`${CLIPS}/c${n}.txt`, s.caption);
  // ponytail: the `next dev` "1 Issue" toast (dev-only overlay, absent in a production build) sits
  // bottom-left from the end of the brief turn on; blur it out rather than re-record.
  const mask = s.src === SRC && s.from >= m.brief_done - 2 ? 'delogo=x=16:y=840:w=110:h=44,' : '';
  let vf = `${mask}setpts=(PTS-STARTPTS)/${speed.toFixed(3)},fps=${FPS},scale=${W}:${H}:flags=lanczos,` +
    `drawtext=fontfile=${esc(FONT)}:textfile=${ct}:fontsize=40:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=22:x=(w-tw)/2:y=h-th-70`;
  if (speed >= 2) {
    const bt = text(`${CLIPS}/b${n}.txt`, `${Math.round(speed)}× speed`);
    vf += `,drawtext=fontfile=${esc(FONT)}:textfile=${bt}:fontsize=32:fontcolor=white:box=1:boxcolor=0xe8590c@0.9:boxborderw=14:x=w-tw-50:y=140`;
  }
  run(['-ss', s.from.toFixed(2), '-t', dur.toFixed(2), '-i', s.src, '-vf', vf, ...enc, f]);
  console.log(f, `${dur.toFixed(1)}s @${speed.toFixed(1)}x -> ${(dur / speed).toFixed(1)}s`);
  files.push(f);
}
card('Vessel', 'github.com/Adiiiicodes/Vessel', 4);

writeFileSync(`${CLIPS}/list.txt`, files.map((f) => `file '${f}'`).join('\n'));
run(['-f', 'concat', '-safe', '0', '-i', `${CLIPS}/list.txt`, '-c', 'copy', '-movflags', '+faststart', OUTFILE]);
console.log('wrote', OUTFILE);
