// Cuts the recorded take into the narrated demo video using marks.json. One ffmpeg pass per clip, then concat.
// Narration is rendered locally with Kokoro (scripts/demo/say.py); each scene lasts at least as long as its line.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

// Usage: node scripts/demo/cut-video.mjs [out.mp4]   (after record-take and record-features; needs ffmpeg and Kokoro)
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

// [from, to, speed | {fit: seconds}, caption, narration]
const seg = (from, to, speed, caption, say, src = SRC) => ({ from, to, speed, caption, say, src });
const FEAT = `${S}/features/alex`;
const FSRC = `${FEAT}/${readdirSync(FEAT).find((f) => f.endsWith('.webm'))}`;
const f = JSON.parse(readFileSync(`${S}/features/marks.json`, 'utf8'));
const NOTES = `${S}/notes`;
const NSRC = `${NOTES}/${readdirSync(NOTES).find((x) => x.endsWith('.webm'))}`;
const mid = (a, b) => (a + b) / 2;
const plan = [
  seg(m.landing, m.login, 1, 'Vessel is a browser IDE where an agent builds your app inside its own container',
    'Vessel is a browser IDE with a coding agent that builds your app inside its own container, while you watch.'),
  seg(m.login, m.dashboard + 0.5, 1.5, 'Every account gets its own workspaces, metered against a credit wallet',
    'Every account gets its own workspaces, metered against a credit wallet.'),
  seg(m.dashboard + 0.5, m.dialog, 1, 'Start from a template, import a GitHub repo, or just describe what you want',
    'From the dashboard, you can start from a template, import a GitHub repository, or just describe what you want.'),
  seg(m.dialog, m.create + 0.5, 2.2, 'Describe the app in plain English',
    "I'll describe a launch page for a space tourism startup called Nebula, in one sentence."),
  seg(m.create + 0.5, m.agent_start - 3, { fit: 7 }, 'Vessel picks a starter template, provisions a container and starts the dev server',
    "Vessel picks a starter template, provisions a container, and starts the dev server. That takes a couple of minutes, so we'll skip ahead."),
  seg(m.agent_start - 3, mid(m.agent_start, m.brief_done), { fit: 9 }, 'The agent plans, writes files, and must pass a typecheck before it may stop',
    "The agent runs in the same container as the editor. It reads the project, plans, and writes files, and it has to pass a typecheck before it's allowed to stop."),
  seg(mid(m.agent_start, m.brief_done), m.brief_done, { fit: 7 }, "It never sees the model key: calls go through a metered gateway with a spend cap",
    "It never sees the model provider's key. Every call goes through a metered gateway in the API, with a spend cap the wallet can cover."),
  seg(m.brief_done, m.preview_start_click, 1, 'Each turn ends with the files it changed and the result of its checks',
    'When the turn ends, the panel lists every file it changed, twelve here, and the result of its checks.'),
  seg(m.preview_start_click, m.editor, 1, 'The site is already running in the live preview',
    "And there's the site, already running in the live preview: a starfield, a launch countdown, and a booking form."),
  seg(f.a_editor - 1, f.a_committed + 1, 1.5, 'A full workbench: Monaco, search, source control',
    "It's a full workbench: a Monaco editor, project search, and source control, where the agent's work gets committed.", FSRC),
  seg(m.terminal, m.followup, 1, '…and a terminal in the same container the agent used',
    'And a real terminal, in the same container the agent used.'),
  seg(m.followup, m.followup_sent + 1, 1.5, 'Follow-ups edit the existing project instead of starting over',
    'Follow-ups edit the existing project, instead of starting over.'),
  seg(m.followup_sent + 1, m.followup_done, { fit: 10 }, 'The agent reads its own code, adds a component, and checks its work again',
    "I'll ask for a pricing section. The agent reads its own code, adds a component, and checks its work again."),
  seg(m.followup_done, m.followup_done + 5, 1, 'Done: three files changed, and its checks pass',
    'Done. Three files changed, and the checks pass.'),
  seg(m.preview_after, m.end, 1.3, 'The new pricing cards, live in the preview',
    'And the new flight pricing cards are live in the preview.'),
  seg(f.a_invite - 0.5, f.a_usage, 1, 'Share a workspace: invite a teammate by email',
    'Workspaces can be shared. Here I invite a teammate to my team, by email.', FSRC),
  seg(f.a_presence - 2, f.a_live_edit + 10, 1.3, 'Presence, file locks, and live edits with named cursors',
    "When Sam opens the workspace, his avatar appears. The file he's editing is locked for everyone else, and his typing and his cursor show up live.", FSRC),
  seg(11, 25, 1.6, 'A notepad the whole team shares',
    "There's a shared notepad for the team, too.", NSRC),
  seg(f.a_voice_joined - 0.5, f.a_voice_joined + 4.5, 1, 'Voice chat, built into the workspace',
    "And when it's easier to talk, there's voice chat, built into the workspace.", FSRC),
  seg(m.preview_start_click, m.preview_start_click + 4, 1, 'Describe it, watch it get built, then keep working on it together',
    "Describe it, watch it get built, then keep working on it, together. That's Vessel."),
];

// Narration: render every line once (cached by text), then read each line's length.
const VOICE = process.env.VOICE ?? 'af_heart';
const KOKORO = process.env.KOKORO_DIR ?? `${homedir()}/.cache/kokoro-onnx`;
const TTS = `${S}/tts`;
mkdirSync(TTS, { recursive: true });
const wavFor = (t) => `${TTS}/${VOICE}-${createHash('sha1').update(t).digest('hex').slice(0, 12)}.wav`;
writeFileSync(`${TTS}/jobs.json`, JSON.stringify(plan.map((p) => ({ text: p.say, out: wavFor(p.say), voice: VOICE }))));
execFileSync(`${KOKORO}/.venv/bin/python`, [`${ROOT}scripts/demo/say.py`, `${TTS}/jobs.json`], { stdio: 'inherit' });
const lengthOf = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }));
const LEAD = 0.25, TAIL = 0.45; // silence before and after each line

const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
let n = 0;
const files = [];
function text(file, t) { writeFileSync(file, t); return esc(file); }
function run(args) { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' }); }
const venc = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS)];
const aenc = ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'];

function card(title, sub, dur) {
  const f = `${CLIPS}/${String(n++).padStart(2, '0')}.mp4`;
  const tt = text(`${CLIPS}/t${n}.txt`, title), st = text(`${CLIPS}/s${n}.txt`, sub);
  run(['-f', 'lavfi', '-i', `color=c=0x0f1714:s=${W}x${H}:d=${dur}:r=${FPS}`, '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`, '-vf',
    `drawtext=fontfile=${esc(BOLD)}:textfile=${tt}:fontsize=120:fontcolor=white:x=(w-tw)/2:y=h/2-130,` +
    `drawtext=fontfile=${esc(REG)}:textfile=${st}:fontsize=44:fontcolor=0xb8c4bf:x=(w-tw)/2:y=h/2+40,` +
    `fade=in:st=0:d=0.5,fade=out:st=${dur - 0.5}:d=0.5`, '-t', String(dur), ...venc, ...aenc, f]);
  files.push(f);
}

card('Vessel', 'Describe an app. Watch an agent build it.', 3.5);
for (const s of plan) {
  const dur = s.to - s.from;
  if (!(dur > 0.3)) { console.log('skip', s.caption, dur); continue; }
  const wav = wavFor(s.say);
  const need = LEAD + lengthOf(wav) + TAIL;
  // Sped-up waits stretch to the line; a 1x scene shorter than its line holds its last frame.
  const speed = typeof s.speed === 'object' ? Math.max(1, dur / Math.max(s.speed.fit, need)) : s.speed;
  const out = Math.max(dur / speed, need);
  const hold = out - dur / speed;
  const f = `${CLIPS}/${String(n++).padStart(2, '0')}.mp4`;
  const ct = text(`${CLIPS}/c${n}.txt`, s.caption);
  // A take that shows the `next dev` "1 Issue" toast (dev-only) can blur it: MASK_FROM=<seconds into the take>.
  const mask = process.env.MASK_FROM && s.src === SRC && s.from >= Number(process.env.MASK_FROM) ? 'delogo=x=16:y=840:w=110:h=44,' : '';
  let vf = `${mask}setpts=(PTS-STARTPTS)/${speed.toFixed(3)},fps=${FPS},scale=${W}:${H}:flags=lanczos,` +
    (hold > 0.01 ? `tpad=stop_mode=clone:stop_duration=${hold.toFixed(2)},` : '') +
    `drawtext=fontfile=${esc(FONT)}:textfile=${ct}:fontsize=40:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=22:x=(w-tw)/2:y=h-th-70`;
  if (speed >= 2) {
    const bt = text(`${CLIPS}/b${n}.txt`, `${Math.round(speed)}× speed`);
    vf += `,drawtext=fontfile=${esc(FONT)}:textfile=${bt}:fontsize=32:fontcolor=white:box=1:boxcolor=0xe8590c@0.9:boxborderw=14:x=w-tw-50:y=140`;
  }
  const af = `aformat=sample_rates=48000:channel_layouts=stereo,adelay=${Math.round(LEAD * 1000)}:all=1,apad`;
  run(['-ss', s.from.toFixed(2), '-t', dur.toFixed(2), '-i', s.src, '-i', wav,
    '-filter_complex', `[0:v]${vf}[v];[1:a]${af}[a]`, '-map', '[v]', '-map', '[a]', '-t', out.toFixed(2), ...venc, ...aenc, f]);
  console.log(f, `${dur.toFixed(1)}s @${speed.toFixed(1)}x -> ${out.toFixed(1)}s (line ${(need - LEAD - TAIL).toFixed(1)}s)`);
  files.push(f);
}
card('Vessel', 'github.com/Adiiiicodes/Vessel', 4);

// Concat, then bring the narration to a steady -16 LUFS (video stream copied).
writeFileSync(`${CLIPS}/list.txt`, files.map((f) => `file '${f}'`).join('\n'));
run(['-f', 'concat', '-safe', '0', '-i', `${CLIPS}/list.txt`, '-c', 'copy', `${CLIPS}/joined.mp4`]);
run(['-i', `${CLIPS}/joined.mp4`, '-c:v', 'copy', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', ...aenc, '-movflags', '+faststart', OUTFILE]);
console.log('wrote', OUTFILE);
