// node_modules materialization routing.
//
// Every GENERATION preview boot used to run materializeNodeModulesIfSymlinked,
// which `cp -a`s the ENTIRE baked template tree (measured: 33 s standard, 85 s on
// the 3D template — all gVisor-taxed syscalls) before the dev server could even
// start compiling. The template-backed reconcile (probe declared deps → delta
// install into its own prefix → per-package symlink FARM over the read-only
// template) already did this cheaply on resume; the fix is to run it on generation
// too, leaving `cp -a` as the fallback for trees we cannot reproduce faithfully.
//
// That only holds if nothing then `npm install`s inside /app: npm's reify replaces
// a symlinked top-level package with a registry download, so an install over a
// farm re-fetches the whole tree. The undeclared-bare-import scan is the one pass
// that must still run on generation, so it gains a report-only mode whose installs
// go through the delta prefix instead. These tests pin both halves.

import { describe, it, expect } from 'vitest';
import { buildDepScanScript, parseScannedMissingSpecs } from './pipeline.service.js';
import { buildSymlinkFarmScript, farmOk } from './resume-deps.js';

describe('buildDepScanScript', () => {
  const scanOnly = buildDepScanScript({ workDir: '/app', install: false });
  const installing = buildDepScanScript({ workDir: '/app/website', install: true });

  it('report-only mode never runs npm inside the app', () => {
    // The guard sits between the report line and the install, so the caller still
    // learns every gap while the read-only farm is left untouched.
    expect(scanOnly).toContain('if (!false) continue;');
    expect(scanOnly).toContain("console.log('INSTALL_MISSING ' + spec);");
  });

  it('installing mode keeps the in-container npm install', () => {
    expect(installing).toContain('if (!true) continue;');
    expect(installing).toContain("cp.execSync('npm install ' + spec");
  });

  it('scopes the scan to the given workspace (dual runs use /app/website)', () => {
    expect(scanOnly).toContain('const APP_DIR = "/app";');
    expect(installing).toContain('const APP_DIR = "/app/website";');
  });

  it('injects the pinned breaking-major versions', () => {
    expect(scanOnly).toContain('"zustand":"4.5.5"');
  });

  it('no longer references the undeclared NODE_BUILTINS set', () => {
    // It threw ReferenceError on the FIRST non-framework import of every app, so
    // the scanner died before SCAN_DONE and this whole pass was silently dead.
    // `BUILTIN` already contains require('module').builtinModules.
    expect(scanOnly).not.toContain('NODE_BUILTINS');
    expect(scanOnly).toContain("require('module').builtinModules");
  });

  it('leaves no placeholder unresolved', () => {
    for (const s of [scanOnly, installing]) {
      expect(s).not.toContain('__PIN__');
      expect(s).not.toContain('__APPDIR__');
      expect(s).not.toContain('__INSTALL__');
    }
  });
});

describe('parseScannedMissingSpecs', () => {
  it('collects the reported specs, deduped, keeping the pinned version', () => {
    const out = parseScannedMissingSpecs(
      ['INSTALL_MISSING zustand@4.5.5', 'INSTALL_MISSING lucide-react', 'INSTALL_MISSING zustand@4.5.5', 'SCAN_DONE'].join('\n'),
    );
    expect(out).toEqual(['zustand@4.5.5', 'lucide-react']);
  });

  it('returns null without the sentinel so a crashed scan is never read as "nothing missing"', () => {
    expect(parseScannedMissingSpecs('ReferenceError: NODE_BUILTINS is not defined')).toBeNull();
    expect(parseScannedMissingSpecs('')).toBeNull();
  });

  it('returns [] for a clean scan that found nothing', () => {
    expect(parseScannedMissingSpecs('SCAN_DONE')).toEqual([]);
  });
});

describe('the farm is what a template-backed workspace boots from', () => {
  // Same builder on both paths — generation and resume — so a workspace whose
  // node_modules is the read-only template symlink ends up with an ordinary,
  // complete node_modules that Next/webpack and Metro resolve with no config.
  const fresh = buildSymlinkFarmScript({ workDir: '/app', deltaPackages: ['lucide-react'] });
  const resumed = buildSymlinkFarmScript({ workDir: '/app', deltaPackages: ['zod'] });

  it('replaces the template symlink with a REAL dir of per-package symlinks (no full copy)', () => {
    for (const script of [fresh, resumed]) {
      expect(script).toContain('mkdir -p node_modules.farm');
      expect(script).toContain('ln -s "$T"/* node_modules.farm/');
      // The whole point: never a recursive copy of the template tree.
      expect(script).not.toContain('cp -a "$T"');
    }
  });

  it('gives the workspace a WRITABLE top-level node_modules', () => {
    // `mv` of a real directory over the symlink — so a later write lands in /app,
    // never through to /opt/resources.
    expect(fresh).toContain('rm -f node_modules; mv node_modules.farm node_modules');
  });

  it('handles a node_modules that is already a real farm (repeat heals splice in place)', () => {
    expect(fresh).toContain('elif [ -d node_modules ]');
  });

  it('reports success only when a dev-server binary actually resolves', () => {
    expect(farmOk('FARM_OK')).toBe(true);
    expect(farmOk('FARM_NO_BINS')).toBe(false);
    expect(farmOk('FARM_NO_TEMPLATE')).toBe(false);
  });
});
