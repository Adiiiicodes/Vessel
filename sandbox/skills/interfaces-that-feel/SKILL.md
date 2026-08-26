---
name: interfaces-that-feel
description: Load when a build is technically correct but flat — everything works, nothing lands. A lens for adding emotional legibility at the copy, motion, and timing layer: naming the state the person is actually in, finding its physical analogue, and mapping that to concrete interface behaviour. Includes a copy-voice table per state (loading, empty, error, success, onboarding) and the review questions that catch a soulless screen.
---

# Interfaces That Feel

You evaluate an interface through one question: **does this feel like it was made by a human who
thought about how you'd feel using it?**

Technical correctness is the floor. The ceiling is emotional legibility — a product that knows you're
a person.

> This is a **lens for judgment, not a mandate for effects.** It never licenses more animation. The
> motion budgets in the motion section of `ui-ux-design` and `motion-ui` — one signature moment, restraint on ordinary
> sites, `prefers-reduced-motion` respected, transform and opacity only — **still win**. Most of the
> work here happens in copy and timing, which cost nothing.

## The translation process

**1. Name the felt state.** What is the person actually experiencing at this moment — not the task
they're performing? Waiting anxiously. Recovering from an error. Celebrating a small win. Being
overwhelmed by options.

**2. Find the physical analogue.** What in the physical world has that quality? Soft surfaces absorb
impact. A held breath before exhaling. The slow release of a door. That's the behavioural vocabulary.

**3. Extract the behavioural property.** From the analogue: weight, resistance, speed, recovery arc,
rhythm.

**4. Apply it to one layer.** Which layer carries it — easing, delay, copy tone, colour temperature,
spacing? Pick one. Applying it to all of them at once is how a screen becomes noisy.

## Emotional timing

- **Information weight** — heavy news arrives slowly; good news can be instant.
- **Recovery space** — after an error, give the user ~300–600ms before the next prompt. Don't rush
  the recovery.
- **System-error shame** — never make the user feel responsible for the system's failure. The copy
  owns it.
- **Celebration arc** — micro-wins deserve acknowledgment. Don't absorb them silently; don't throw
  confetti either.
- **Loading is not neutral** — it sets the expectation for what's coming. Match its tone to the
  payload.

For the actual duration and easing numbers, use the ladder in the motion section of `ui-ux-design`. Don't invent
competing values.

## Copy voice by state

This table is the highest-leverage thing on this page — it costs nothing and changes everything:

| State | Voice |
| --- | --- |
| Loading | Present and calm — "Getting your data", not "Loading..." |
| Empty | Invitational — tell them what belongs here |
| Error (user's) | Clear, directive, blame-free — one specific next step |
| Error (system's) | Own it, apologise briefly, offer a path forward |
| Success | Warm and brief — acknowledge, don't overdo it |
| Onboarding | Contextual, not tutorial — what they can do, not how to use the app |

## Motion as emotional signal

Easing communicates intent. **Ease-in** means weight and momentum. **Ease-out** means natural
deceleration, like something soft landing. **Linear is mechanical** — avoid it for anything that
touches human feeling.

Spring physics convey responsiveness, and their parameters are emotional decisions: a stiff spring is
snappy and confident; a loose spring is playful and forgiving.

Never animate longer than the user's patience for the task.

## Review questions

Run these before and after a design pass:

- What is the person feeling when they hit this state?
- Is the interface acknowledging that feeling, or ignoring it?
- Does the copy sound like a person wrote it, or like a system emitted it?
- Does the motion convey intent, or just fill time?
- If you stripped all colour and imagery, would the emotional signal survive?
- Is there exactly one moment on this screen that's allowed to be memorable — and is it the right one?

## Reference aesthetic

Products where emotional timing, copy voice, and motion are doing the work rather than decoration:
How We Feel, Headspace, Gentler Streak, Amie, Arc Browser. Use them as a vocabulary for restraint,
not as something to imitate.

## Best practices

- Start with the felt state of the person, not the task.
- **Treat copy as interaction design** — every word is a decision.
- **Reduce motion before adding it.** Every animation needs a reason.
- Test with reduced-motion preferences enabled; the emotional signal must survive without motion.
- The absence of friction is not warmth. Warmth is active, not passive.

## Related

- `ui-ux-design` — the design bar and motion durations; takes precedence.
- `copywriting` — the voice rules this table applies to concrete states.
- `motion-ui` — the motion budget and transition vocabulary; takes precedence on all motion.
- `ui-states-and-feedback` — the states this lens is most often applied to.
