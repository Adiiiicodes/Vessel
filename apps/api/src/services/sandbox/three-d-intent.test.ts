// A 3D request typed into the ordinary "Website" flow.
//
// Both build types stage the same template with the same three.js, so this
// promotion installs nothing and changes no scaffold — it only decides whether
// the model is handed the scene catalog, the 3D rules and the pointer to the
// react-three-fiber skill. Withholding those from someone who asked for 3D in
// words is what produces improvised geometry.
//
// The cost of a false positive is real though: a WebGL canvas on a site that
// wanted a well-set headline. So the detector demands the user actually said
// something spatial.

import { describe, it, expect } from 'vitest';
import { detectThreeDIntent, effectiveMotionLevel } from './three-d-intent.js';

describe('detectThreeDIntent', () => {
  it.each([
    'a landing page with a 3D hero',
    'build a 3d product showcase',
    'use three.js for the background',
    'a WebGL particle background',
    'a rotating model of our headphones',
    'landing page with an interactive model of the device',
    'we want a product configurator on the home page',
    'a spinning globe showing our offices',
    'add a particle field behind the hero',
  ])('fires on %s', (p) => {
    expect(detectThreeDIntent(p).detected).toBe(true);
  });

  it.each([
    'make it pop with a modern immersive feel',
    'a bold, cinematic landing page',
    'lots of smooth animations as you scroll',
    'a dynamic hero section with depth',
    'a clean portfolio site',
  ])('stays quiet on %s', (p) => {
    // These describe motion and mood, not a third dimension. Promoting on them
    // would put a canvas on pages that wanted typography.
    expect(detectThreeDIntent(p).detected).toBe(false);
  });

  it('reports what matched, so a bad promotion is diagnosable', () => {
    expect(detectThreeDIntent('a 3D hero').match?.toLowerCase()).toContain('3d');
  });
});

describe('effectiveMotionLevel', () => {
  it('promotes an animated build that asks for 3D', () => {
    const r = effectiveMotionLevel('animated', 'landing page with a rotating 3D model of our bike');
    expect(r.motionLevel).toBe('3d');
    expect(r.promoted).toBe(true);
  });

  it('leaves an animated build alone when nothing asked for 3D', () => {
    const r = effectiveMotionLevel('animated', 'a clean landing page for a bakery');
    expect(r.motionLevel).toBe('animated');
    expect(r.promoted).toBe(false);
  });

  it('never promotes a standard build', () => {
    // 'standard' is mobile or a Figma import. A native app has no browser page,
    // and a pixel-faithful recreation would be fought by a 3D layer.
    const r = effectiveMotionLevel('standard', 'a 3D website');
    expect(r.motionLevel).toBe('standard');
    expect(r.promoted).toBe(false);
  });

  it('is a no-op when the user already picked the 3D build type', () => {
    const r = effectiveMotionLevel('3d', 'a 3D website');
    expect(r.motionLevel).toBe('3d');
    expect(r.promoted).toBe(false);
  });

  it('only ever moves upward', () => {
    // There is no path from '3d' back down: the user chose that build type
    // explicitly and a prompt that happens not to say "3D" must not undo it.
    for (const prompt of ['a plain site', 'no 3d please', '']) {
      expect(effectiveMotionLevel('3d', prompt).motionLevel).toBe('3d');
    }
  });
});
