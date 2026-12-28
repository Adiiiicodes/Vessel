# Design the scene and website together

## Understand the visual request

Start with the audience, subject, emotional tone, primary action and explicit constraints. Inspect each supplied image. Separate product references from page screenshots, logos and mood references. A screenshot guides composition; an object photo guides geometry. Neither should automatically replace the user's written instructions.

For recreation, list the features a viewer would use to identify the subject: outline, width-to-height ratios, negative spaces, joints, color blocks and surface finish. Preserve these through the modeling process. Multiple views of the same object are evidence; unrelated images are not additional views. For inspiration, identify the transferable qualities and name what will change. If no relationship is specified, preserve the image's defining visible qualities while fitting the written brief. Record any ambiguity and conservative assumptions in Reference:.

With no image or a vague prompt, infer a coherent concept from the purpose. Compare a few genuinely different visual approaches briefly and commit to one. Do not fall back to a generic orb or a fixed product stage. Explain the chosen concept in a sentence that would not fit every other company.

## Make concrete decisions in DESIGN.md

| Decision | What to record |
| --- | --- |
| Object | A specific physical subject or named abstract composition |
| Reference | Paths, recreation/inspiration interpretation, observed features, inferred hidden surfaces |
| Layout | Content hierarchy, justified sections, canvas placement, negative space and mobile adaptation |
| Type | Available font families, weights and responsive scale appropriate to this brand |
| Palette | Canvas, ink, object and accent colors; how they remain readable together |
| 3D direction | Bounds, silhouette, modeled parts, surface finishes, lighting, camera and motion purpose |

The plan is a commitment to an outcome, not a request for hidden reasoning. Keep it concise enough to implement. There is no required archetype, theme, font pair, section count, camera angle or material palette. Explicit user requests win over novelty: consistent brand identity is more important than arbitrary variation.

## Compose before adding detail

Make the scene and DOM share one composition. Reserve space for the headline and primary action before choosing camera framing. An object can carry an opening, frame content, or change meaning through a scroll sequence; choose the relationship for this brief. Wrapper defaults may be overridden through supported props and surrounding CSS. Do not transplant a finished demo layout.

On small screens, recompute the relationship: adjust camera distance/fov and object position so the silhouette fits the narrower aspect ratio, then place text where it remains readable. Do not merely shrink the desktop layout. Keep requested 3D visible early, but prioritize explicit user composition instructions. Avoid forcing every site into an identical full-screen pedestal.

## Model for recognition

Work from bounds and silhouette to structure to detail. Select operations based on the shape: lathe for rotational profiles, swept/tapered curves for continuous bends, bevelled extrusion for truly flat parts, custom surfaces for varying depth. A legitimate flat panel should stay flat. Organic forms need continuous curvature; a pile of disconnected primitive solids rarely conveys them.

Name meaningful sub-assemblies, but do not impose a count. A single authored shader surface or an instanced field can be rich; fourteen identical meshes can still be generic. Add seams, bevels, joints and details only where they belong and where the camera can show them. Preserve regular spacing on precision-made parts. Seeded irregularity is appropriate only when the subject calls for it.

## Match materials and lighting to the brand

Use StudioStage's reliable lifecycle and supported controls. Choose its ground, fog, turn and framing intentionally. Use premiumMaterials when suitable, or author memoized physical materials for the subject. Avoid applying the same clearcoated metal finish to every object. Separate surfaces through roughness, reflectivity, transmission and color, not decorative lights alone.

The object needs a readable outline against the page. Inspect both bright and shaded faces; a black silhouette with a glowing edge is not a detailed product. Lighting should reveal the shape. Effects and motion must not hide a modeling defect or block the primary action.

## Review the result

Check desktop and mobile views, plus a side or three-quarter view of the object. Compare the defining features with the prompt/reference, then review the whole page for coordinated typography, palette and hierarchy. Repair the largest mismatch first. Verify loading, WebGL fallback, reduced motion, scroll and interactions separately from visual quality.

Do not claim exact photographic reconstruction or guaranteed originality from a source scan. Code gates detect missing work and unsafe constructs; rendered evidence is needed to judge visual fidelity. If inspection is unavailable, report that limitation rather than claiming the scene was visually verified.
