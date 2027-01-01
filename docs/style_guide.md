# Motion style guide

The house style for Vessel's product films. It is drawn from one reference:
a 48-second SaaS launch film for an AI payment assistant
(`demo-video/reference video/reference video.mp4`, 1920x1080, 30 fps, with a
music bed). The reference was studied from 96 frames taken every 0.5 s
(`demo-video/frames/f_000.png` is 0.0 s, and each file after it is 0.5 s
later), 10 fps strips of every transition, FFmpeg scene detection, sampled
colours and an audio level pass.

What to take from it is the grammar: how the film moves, how text arrives,
how scenes hand over. Its brand, copy, logo and UI belong to its owners, and
the faint studio watermark in its top-left corner must never be copied.
Section 10 translates the grammar into Vessel's palette.

## 1. The look in one paragraph

A clean, glossy, digital film. It alternates between two worlds: a dark
aubergine void with one purple glow rising from the bottom, and a bright
off-white room with soft lavender and mint haze. Big, quiet sentences
(two to six words) are assembled word by word in the middle of the frame, and
real product UI floats in 3D perspective under a slowly moving camera. It
never holds still, never uses grain, and almost never hard-cuts: each scene
grows out of an object in the last one.

## 2. Structure and shot lengths

48 s, 21 beats, with an average beat of about 2.2 s. Text-only beats run
1.0-1.5 s; UI beats run 2.4-3.6 s. FFmpeg found only three hard cuts
(21.0 s, 30.0 s, 47.1 s). Every other change is a move, a morph or a blur.

| Time | Beat | World | How it arrives |
|---|---|---|---|
| 0.0-4.3 | Hook: "Still manually entering payment details?" | dark | typewriter with caret; UI cards fly in behind, camera pulls back |
| 4.3-5.4 | "Meet" | dark | blur-in and scale-up, then a whip off to the right |
| 5.4-8.0 | Logo lockup and tagline pill | dark | wordmark slides in with motion blur; pill outline draws on, tagline types |
| 8.0-9.5 | "Send one or multiple invoices" | dark | words slide in one by one; the line tracks left like a ticker |
| 9.5-13.0 | "New mail" button becomes an email client | dark | a glowing pill morphs into the real button, camera pulls out to a tilted window |
| 13.0-14.1 | "to your … email" over the UI | dark | headline rises over the window, then zoom-through to black |
| 14.1-16.4 | "It extracts [invoice] all key details" | dark | document flies in from depth; words open up on either side of it |
| 16.4-19.8 | Invoice scan | dark | corner brackets frame it; fields light up one after another |
| 19.8-21.0 | "And seconds later" | dark | blur-fade, drifting upward |
| 21.0-23.4 | Confirmation email | light | hard cut; tilted window drifts, cursor clicks |
| 23.4-27.0 | "Time for a quick ✦ check" | light | a sparkle flies an arc and lands inside the sentence as a glyph |
| 27.0-28.4 | Dashboard | light | tilted window sweeps in with a rim light |
| 28.4-30.0 | "DRAFT" chip close-up | light | macro shot, shallow depth of field, cursor press |
| 30.0-33.4 | Payment form | dark | hard cut; the form scrolls under a tilted camera |
| 33.4-35.0 | "Send for approval" | dark | macro on the button, with a click and press |
| 35.0-37.0 | Approvers list | dark | rows pop in, spinner turns into a check |
| 37.0-38.0 | "Payment approved" | dark | glass pill; letters rise in on a wave |
| 38.0-40.5 | "Payment sent" | dark | pill shrinks to a ring, the ring draws a check |
| 40.5-42.0 | "Save time. Avoid errors" | light | the card shrinks, bends and falls away, revealing white |
| 42.0-44.0 | "Stay in control" | light | giant sparkle line art sweeps across the frame |
| 44.0-47.1 | End logo and URL pill | light | mark untwists in 3D, wordmark types on, URL pill grows from a dot |

**Rhythm rules**
- One idea per beat. A beat is either a sentence or a UI moment, rarely both.
  When both appear, the text sits over the UI for about 1 s, then the UI
  takes the frame.
- A finished sentence is held for only 0.3-0.6 s before it leaves.
- The cut is the exception (three in 48 s). Use one to flip between the
  dark and light worlds, and once at the very end.
- Alternate worlds in acts: dark (problem and setup), light (the moment it
  works), dark (the flow), light (payoff and logo).

## 3. Typography

- **Face.** A geometric neo-grotesk with a large x-height, round bowls,
  double-storey `a`, single-storey `g` and flat terminals (in the Aeonik or
  General Sans family). **For Vessel use Geist**, which is already in the
  repo and close in construction. The wordmark is the same family in Bold.
- **Weights.** Headlines are Regular or Light. Nothing in the film's
  sentences is bold; emphasis comes from colour, not weight. Logo wordmark
  only: Bold.
- **Sizes at 1920 wide.** Hero sentence about 110-130 px. A sentence sharing
  the frame with an object is about 70-80 px. UI labels and the tagline pill
  are about 40-44 px.
- **Tracking.** Slightly tight (-1% to -2%) on the hero size, normal below
  that.
- **Case.** Sentence case, with no all-caps. Ending punctuation appears only
  where it carries meaning ("?", ".").
- **Placement.** Horizontally centred, on or just above the optical centre.
  One line only: long sentences are split across beats ("Send one or
  multiple invoices" / "to your … email").
- **Two-tone emphasis.** The first words are plain (white on dark,
  near-black on light). The key word or phrase is tinted with the accent,
  often as a left-to-right gradient from the text colour into the accent, as
  in "entering" and "details?" (white to lavender), "quick" (purple) and
  "errors" (which fades into mint).

## 4. How text enters and exits

Six entrances appear, always one per beat. Each is about 0.3-0.6 s per word
or object, with a fast-out, slow-in ease (exponential out).

1. **Typewriter with caret** (0-4 s). About one character every two
   frames. A thin vertical caret in the text colour rides the end. Newly
   typed characters arrive dim and lavender and settle to full white over
   about 0.3 s, which gives a soft trailing gradient behind the caret.
2. **Blur-in with scale** ("Meet", 4.3 s). It starts at roughly 20 px
   Gaussian blur, 90% scale and tinted with the accent. Over about 0.6 s it
   sharpens, grows to 100% and whitens.
3. **Word-by-word slide** ("Send one or multiple invoices", 8 s). Each word
   starts 60-100 px to the right, blurred and at 30% opacity, then slides
   into place. The whole line keeps tracking left as words are added, so the
   newest word lands near centre and the first words drift off the left
   edge. Words are about 0.25 s apart.
4. **Rise on a wave** ("Payment approved", 37 s). The letters or words
   start 20-30 px below the baseline, staggered, and settle with a tiny
   overshoot.
5. **Type-on inside a container** (tagline pill, URL pill). First the
   container appears: an outline draws itself, or a dot grows into a pill.
   Then the text types in from the left with a soft right-edge fade.
6. **Words part around an object** ("It extracts [invoice] all key
   details", 14 s). The object flies in first. The phrase fades and
   un-blurs on its left and right, pushed apart by the object.

**Exits** are faster than entrances (0.2-0.4 s). Four kinds are used:
- blur-out with fade, drifting slightly upward;
- a whip to one side with heavy horizontal motion blur (after "Meet");
- the camera pushing through the text into the next scene;
- the text simply being covered by an arriving object.

Text never slides out the way it came in, and never fades without blur.

## 5. Camera

All "camera" moves are moves of a virtual 3D camera over flat UI layers.
- **Always moving.** Every hold has a slow drift or push-in, about 2-5%
  scale or 20-40 px travel per second. A completely static frame never
  occurs.
- **Perspective tilt.** UI windows sit at about 8-15° of rotation on X
  and Y, with the far edge receding. The tilt eases slowly while the shot
  holds.
- **Macro inserts.** The camera gets very close on the control that
  matters (the "New mail" button, the "DRAFT" chip, "Send for approval"),
  with strong depth of field: the control is sharp and everything else
  falls off into blur.
- **Pull-back reveal.** Start on a detail, then pull back to show where it
  lives (button to full email client, 9.5-11 s).
- **Push-through.** Drive the camera into the UI until it fills the frame
  or goes dark, then arrive in the next scene (14 s).
- **Whip pan.** A very fast lateral move with motion blur, used once,
  between the name and the logo.
- **Depth of field everywhere.** Foreground and background cards are
  blurred by depth, as in the hook's floating forms. Only the subject plane
  is sharp.

## 6. Transitions

In order of how often they are used:
1. **Object morph or match.** The outgoing shape becomes the incoming
   thing: a glowing pill becomes the real "New mail" button; "Payment
   approved" shrinks into the progress ring; the "Payment sent" screen
   shrinks into a card.
2. **Push-through or zoom-through** into the UI.
3. **Card bend-away.** The finished card shrinks, bows like paper and
   drops out of frame, revealing the next world (40.5 s).
4. **Blur dissolve** between two text beats.
5. **Motif carry.** The sparkle is one continuous character: it appears
   alone, flies an arc with a trail, lands inside a sentence, and returns
   as giant line art.
6. **Hard cut.** Only to flip dark and light, and once at the end to black.

## 7. Animation details

- **Easing.** Arrivals are fast-out, slow-in (like cubic-bezier 0.16, 1,
  0.3, 1). Anything moving fast carries motion blur. Springs with a small
  overshoot are used only for pops: rows, check marks, the approval rise.
- **Cursor.** A clean macOS-style hand pointer. It glides on eased curves,
  rests for a beat, and presses with a quick scale-down and up (the button
  dims on press).
- **Loaders and success.** A spinner becomes a check mark; a ring draws
  itself, then a check draws inside it, in the success colour with a glow.
- **Glow pills.** Primary moments sit in capsule buttons with a gradient
  fill (lavender to violet to mint at the edge), an inner highlight and an
  outer bloom.
- **Scan brackets.** Four corner brackets snap around the document, then
  field boxes light up one by one, about 0.15 s apart.
- **Line art.** Thin (2-3 px) accent strokes draw on along a path and sweep
  through the frame, behind the text.
- **Logo end card.** The mark turns or untwists in 3D into its upright
  pose. The wordmark reveals letter by letter with a fading leading edge.
  A small dark URL pill grows from a dot and types its address. The whole
  end card runs about 3 s.

## 8. Texture, light and grain

- **No film grain.** A static background patch had zero pixel difference
  between consecutive frames. The image is clean and digital; the only noise
  is compression.
- **Glow as the light source.**
  - On dark, a single wide radial purple glow rises from the bottom centre.
    The corners are almost black, which works as a built-in vignette.
  - On light, large soft lavender and mint blobs drift slowly near the
    edges.
- **Rim light.** Tilted windows carry a thin gradient edge light (violet
  to mint) along their top edge.
- **Soft shadows.** UI cards cast wide, low-opacity shadows, and the white
  cards glow faintly on dark backgrounds.
- **Glass.** The key pill is frosted, with a gradient sheen that moves
  slowly across it.

## 9. Colour (sampled)

| Role | Hex | Where |
|---|---|---|
| Void (corners) | `#080005` | dark world edges |
| Glow, mid | `#532483` | dark world, rising glow |
| Glow, core | `#955dda` | bottom-centre hot spot |
| Headline on dark | `#f8f8f8` | sentences |
| Paper | `#fbfbfb` | light world |
| Lavender haze | `#ead9fb` | light world blobs |
| Mint haze | `#e9fcf1` | light world, payoff |
| Accent text on light | `#592b91` | emphasised words |
| Success | `#7ef1b4` | rings, check marks, rim highlights |

The palette is essentially one hue (violet) in two brightness worlds, plus
a mint secondary kept for success moments and edge light.

## 10. Applying it to Vessel

Keep the grammar and swap the palette for Vessel's own tokens
(`apps/web/src/app/globals.css`):

| Reference role | Vessel token | Hex |
|---|---|---|
| Void | `--vessel-bg-deep` | `#0b130f` |
| Dark world base | `--vessel-bg` | `#101a15` |
| Rising glow | `--vessel-field` to `--vessel-accent` at low opacity | `#0e3b2c` to `#ff7135` |
| Headline on dark | `--vessel-text` | `#eef4ef` |
| Accent word, pills | `--vessel-accent` | `#ff7135` |
| Success, rim light | `--vessel-ok` | `#5fd992` |
| Light world paper | new: warm off-white | `#f7f9f7` |
| Light world haze | `--vessel-ok` and `--vessel-accent` at 10-15% | |

A Vessel film in this style, about 45 s:
1. **Hook (dark, typewriter).** "Still wiring up a dev environment?", with
   blurred editor, terminal and config cards floating behind.
2. **Name (blur-in, then whip).** "Meet", then the Vessel lockup with a
   pill: "An IDE with an agent inside".
3. **Brief (word slide).** "Describe the app you want", then a macro on the
   "From a brief" tab, pulling back to the create dialog.
4. **Build (dark, tilted window).** The agent's tool calls stream down the
   panel. Words part around a floating file chip: "It plans · writes ·
   checks".
5. **Flip to light.** The preview fills the frame as the pomodoro timer,
   with a cursor pressing Start and a ring drawing.
6. **Follow-up (macro).** The prompt box types the follow-up, then a macro
   on the "Finished" outcome line as the check ring draws.
7. **Payoff (light, line art).** "Describe it. Watch it build. Keep
   working.", then the Vessel logo end card with a URL pill.

**Production notes**
- This style needs per-word blur, 3D tilt, depth of field and motion blur,
  which FFmpeg `drawtext` cannot do. The current cut
  (`scripts/demo/cut-video.mjs`) is captions over screen capture. Build the
  styled film as HTML and CSS animation rendered to video (the `hyperframes`
  skill is set up for this). Use the Playwright takes in
  `docs/assets/raw-demo/` as the screen plates to tilt and frame.
- Capture UI at 2x device scale, so macro shots stay sharp when the camera
  pushes in.
- Music. The reference has a continuous bed with no silent gaps (mean
  -16 dB, peaks -2 dB, quieter through the middle and lifting for the
  payoff). Cut beats to the music's bars. Text carries the story, so no
  voiceover is needed.
