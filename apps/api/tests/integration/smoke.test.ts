// Phase B11 — Staging smoke test.
//
// End-to-end happy path against a live staging deploy:
//   1. POST /auth/register     → bearer token
//   2. POST /projects          → projectId
//   3. POST /generation        → generationId
//   4. Poll /generation/:id/status until status=running OR timeout
//   5. GET the preview port through /sandbox/proxy/:projectId/ → 2xx
//
// Gated on STAGING_E2E=1 + STAGING_BASE_URL because:
//   - We don't run a live API in CI.
//   - It costs real LLM tokens.
//   - It depends on Anton being deployed and healthy at the target.
//
// Operators run this once per release-candidate against the staging deploy
// (and again after cutover for canary verification).

import { describe, it, expect } from 'vitest';

const e2e = process.env.STAGING_E2E === '1';
const baseUrl = process.env.STAGING_BASE_URL ?? '';

describe.skipIf(!e2e)('B11 smoke — staging end-to-end (STAGING_E2E)', () => {
  it('auth → project → generation → preview returns 200', async () => {
    if (!baseUrl) {
      throw new Error(
        'STAGING_BASE_URL must be set when STAGING_E2E=1 — e.g. https://api.staging.microdolphin.com',
      );
    }

    // ── 1. Register a throwaway user ──────────────────────────────────────
    const stamp = Date.now().toString(36);
    const email = `smoke-${stamp}@firedolphin.test`;
    const password = `smoke-${stamp}-Password!`;

    const regRes = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'Smoke Test' }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { accessToken: string };
    expect(reg.accessToken).toBeTruthy();

    const authHeaders = {
      authorization: `Bearer ${reg.accessToken}`,
      'content-type': 'application/json',
    };

    // ── 2. Create a project ──────────────────────────────────────────────
    const projRes = await fetch(`${baseUrl}/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: `smoke-${stamp}` }),
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };
    expect(proj.id).toBeTruthy();

    // ── 3. Trigger a tiny generation ─────────────────────────────────────
    const genRes = await fetch(`${baseUrl}/generation`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: proj.id,
        prompt: 'a single static html page that says "smoke ok"',
      }),
    });
    expect(genRes.status).toBe(202);
    const gen = (await genRes.json()) as { generationId: string };
    expect(gen.generationId).toBeTruthy();

    // ── 4. Poll status — 6 min budget (generation + container ready) ─────
    const deadline = Date.now() + 6 * 60 * 1000;
    let lastStatus = 'queued';
    while (Date.now() < deadline) {
      const statusRes = await fetch(
        `${baseUrl}/generation/${gen.generationId}/status`,
        { headers: authHeaders },
      );
      const body = (await statusRes.json()) as { status?: string };
      lastStatus = body.status ?? lastStatus;
      if (lastStatus === 'running') break;
      if (lastStatus === 'failed') {
        throw new Error(`Generation failed: ${JSON.stringify(body)}`);
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    expect(lastStatus).toBe('running');

    // ── 5. Hit the preview URL through the sandbox proxy ─────────────────
    const previewRes = await fetch(`${baseUrl}/sandbox/proxy/${proj.id}/`, {
      headers: authHeaders,
      redirect: 'manual',
    });
    // Accept 200 or any 3xx — the dev server is up; redirect to /index.html
    // is also a valid "responding" outcome.
    expect(previewRes.status).toBeGreaterThanOrEqual(200);
    expect(previewRes.status).toBeLessThan(400);
  }, 8 * 60 * 1000);
});
