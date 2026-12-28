# Brief-led palette selection

Use this when the user has not supplied a complete brand palette. The model chooses the palette;
the examples and backend history provide evidence and constraints, never an assigned winner.

## 1. Build the evidence

Extract the subject, audience, use environment, emotional objective, primary action, imagery and
materials. Sample supplied brand assets when present. Separate semantic colours such as error,
success and warning from expressive brand colours. Do not infer a hue from the category alone:
technology does not imply blue, sustainability does not imply green, luxury does not imply gold,
and a futuristic dark product does not imply lime.

## 2. Compare multiple candidates

Create at least three coherent candidates before committing. They must differ materially, not just
by a nearby hex value. Explore different combinations of these independent choices:

| Choice | Option A | Option B | Option C | Option D |
|---|---|---|---|---|
| Ground/value | light neutral | dark tinted neutral | mid-value colour field | alternating light/dark |
| Hue relation | monochromatic | analogous | complementary | split-complementary |
| Chroma | restrained | one saturated action | product-led colour | deliberately drenched |
| Temperature | warm | cool | temperature contrast | materially neutral |
| Source | brand asset | product material | cultural/physical reference | content or artwork |

For each candidate, test one sentence: why does this combination help this exact audience perceive
this exact subject and primary action? Reject explanations that could fit an unrelated product.
Select the candidate with the clearest brief-specific advantage, then record only the final roles
and a concise selection basis in `DESIGN.md`; do not print hidden chain-of-thought.

## 3. Assign roles, then values

Define canvas, elevated surface, primary ink, secondary ink, primary action, accent/focus, border
and semantic feedback roles before choosing final values. Derive a tonal ramp for each necessary
source colour instead of collecting disconnected swatches. This follows Material 3's source-colour
and tonal-palette method and Carbon's role-based token model. Keep expressive colours sparse and
intentional, consistent with Spectrum's colour-system guidance.

For 3D work, include object base, secondary material and emissive/highlight roles. Material
separation must survive in both lit and shaded regions; do not use a neon rim to rescue an unreadable
silhouette. Coordinate the canvas and object palette rather than choosing them independently.

## 4. Avoid recent perceptual repeats

When the build prompt supplies recent primary/accent/canvas values, treat them as exclusions unless
the user supplied fixed brand colours. Compare in a perceptual space such as OKLCH, not as strings:

- A different hex that preserves the same vivid hue family is still a repeat.
- For chromatic accents, move to a meaningfully different hue family; changing only lightness or
  saturation does not count.
- For neutral or nearly neutral schemes, vary temperature, value structure and material treatment.
- Do not add runtime randomness. Variation belongs in the design decision and must remain stable.

Without history, actively reject the common unattended reflexes: neon lime on black, purple/blue
AI glow, cream plus gold luxury, green-for-eco and blue-for-fintech. Any can be correct when the
brief or brand evidence earns it; none is a default.

## 5. Verify accessibility in context

- WCAG 2.2 AA requires at least 4.5:1 for normal text and 3:1 for large text. Non-text UI boundaries
  and meaningful graphics require 3:1 against adjacent colours.
- Test the actual foreground/background pair in every state, including text over images, gradients
  and moving 3D scenes. A swatch is not accessible in isolation.
- Do not use colour as the only way to communicate state or meaning; pair it with text, iconography,
  pattern, position or shape.
- Name implementation tokens by role (`canvas`, `ink`, `action`, `focus`, `border`), not hue.

## Authoritative references

- W3C, WCAG 2.2: https://www.w3.org/TR/WCAG22/#contrast-minimum and
  https://www.w3.org/TR/WCAG22/#non-text-contrast
- W3C, Use of Color: https://www.w3.org/WAI/WCAG22/Understanding/use-of-color
- Android / Material 3 colour process: https://developer.android.com/design/ui/mobile/guides/styles/color
- IBM Carbon colour roles and tokens: https://carbondesignsystem.com/elements/color/overview/
- Adobe Spectrum colour system: https://spectrum.adobe.com/page/color-system/
