// LLM usage routes — per-call token+cost dashboard.
//   GET /usage/generations/:generationId  — JSON: full per-call ledger, totals,
//                                            by-stage/by-model breakdown, and a
//                                            best-effort credits-charged
//                                            correlation (auth, user-scoped).
//   GET /usage/workspaces/:workspaceId     — JSON: workspace totals, exact
//                                            credits-charged total, by-stage/
//                                            by-model breakdown, and a
//                                            per-generation roll-up (auth).
//   GET /usage/projects/:projectId         — the same handler under its old
//                                            name, answering with the RFC 8594
//                                            Deprecation + Link headers (T096).
//   GET /usage/summary?period=…            — JSON: provider cost and credits
//                                            charged SIDE BY SIDE, per run, per
//                                            workspace and per day (auth). The
//                                            two numbers are different units
//                                            from different tables and are never
//                                            merged into one — see
//                                            usage-summary.service.ts.
//   GET /usage/view                        — HTML shell (no auth) that fetches the
//                                            JSON client-side with a Bearer token.
//
// Reads are scoped to the authenticated user, so a user only ever sees their own
// generations' usage.
//
// PROVIDER COST vs CREDITS CHARGED — never the same number, always labelled
// separately in every response below:
//   - `totals.costUsd` / `providerCost` fields = what we paid the LLM/media
//     providers (llm_call_events.cost_usd, NUMERIC, SQL-summed).
//   - `billing` / `billingTotals` fields = what the user was CHARGED
//     (usage_events.credits_charged). The project-level total is exact; the
//     per-generation figure is a best-effort correlation (usage_events carries
//     no generation_id) — see llm-usage.service.ts's module doc for why, and
//     every per-generation `billing` object carries `matched`/`ambiguous` so
//     callers never mistake a guess for a certainty.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LlmUsageService, type BilledCredits } from '../llm-usage.service.js';
import { UsageSummaryService, parseUsagePeriod } from '../usage-summary.service.js';
import type { GenerationUsageSummary } from '../llm-usage.repository.js';

const UNMATCHED_BILLING: BilledCredits = {
  matched: false,
  ambiguous: false,
  creditsCharged: null,
  billedVia: null,
  actionType: null,
  usageEventId: null,
  source: null,
};

function withCorrelationNote<T extends BilledCredits>(
  billing: T,
): T & { correlatedBy: string } {
  return {
    ...billing,
    // How the figure was obtained, so a caller never has to assume. Since
    // migration 058 a generation charge records its generation id and this is
    // an exact join; rows billed before that fall back to a best-effort match
    // by project + call-time window + refinement-type.
    correlatedBy:
      billing.source === 'generation_id' ? 'generation_id' : 'project_and_call_time_window',
  };
}

export async function usageRoutes(fastify: FastifyInstance): Promise<void> {
  const usageSvc = new LlmUsageService(fastify.db, fastify.log);
  const summarySvc = new UsageSummaryService(fastify.db, fastify.log);

  // ── GET /usage/summary ────────────────────────────────────────────────────
  //
  // The account-wide answer to "what did this cost, and what was I charged",
  // which nothing could ask before: the per-generation and per-workspace routes
  // above both need an id, so a user with no id in hand had no way in.
  //
  // `period` is a window, not a page. There is no cursor and no limit, because
  // the groupings are aggregates — a busy month is a few hundred rows, not a
  // few hundred thousand — and a paginated total is not a total.
  fastify.get<{ Querystring: { period?: string } }>(
    '/summary',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const period = parseUsagePeriod(request.query.period);
      const summary = await summarySvc.getSummary(request.userId!, period);
      // `period` is echoed back because an unrecognised value resolves to the
      // default rather than 400ing, and a client must be able to see that it did.
      return reply.send(summary);
    },
  );

  fastify.get<{ Params: { generationId: string } }>(
    '/generations/:generationId',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { generationId } = request.params;
      const userId = request.userId!;
      const [calls, totals, byModel, byStage] = await Promise.all([
        usageSvc.getGenerationLedger(generationId, userId),
        usageSvc.getGenerationTotals(generationId, userId),
        usageSvc.getModelBreakdown(generationId, userId),
        usageSvc.getStageBreakdown(generationId, userId),
      ]);

      const billing = totals.hasData
        ? await usageSvc.getBilledCreditsForGeneration({
            generationId,
            projectId: totals.projectId,
            userId,
            isRefinement: totals.isRefinement ?? false,
            firstCallAt: totals.firstCallAt,
            lastCallAt: totals.lastCallAt,
          })
        : { ...UNMATCHED_BILLING };

      return reply.send({
        generationId,
        projectId: totals.projectId,
        // false ⇒ no ledger rows recorded for this generation at all. The UI
        // must render "no data recorded", never "$0.00" — those are different
        // claims (see CLAUDE.md / this feature's correctness requirements).
        hasData: totals.hasData,
        isRefinement: totals.isRefinement,
        // Provider cost — what we paid OpenRouter/fal.ai. Null iff !hasData.
        totals: totals.hasData
          ? {
              numCalls: totals.numCalls,
              inputTokens: totals.inputTokens,
              cachedInputTokens: totals.cachedInputTokens,
              cacheCreationTokens: totals.cacheCreationTokens,
              outputTokens: totals.completionTokens,
              // Legacy field names kept for the /view dashboard + any existing caller.
              promptTokens: totals.promptTokens,
              completionTokens: totals.completionTokens,
              totalTokens: totals.totalTokens,
              costUsd: totals.costUsd,
            }
          : null,
        // Credits charged — what the USER was billed. Distinct from `totals.costUsd`.
        billing: withCorrelationNote(billing),
        byStage,
        byModel,
        calls,
      });
    },
  );

  // ONE HANDLER, TWO URLS. `/usage/workspaces/:workspaceId` is the name;
  // `/usage/projects/:projectId` is kept for a milestone and answers with the
  // RFC 8594 deprecation headers. The param is read out of whichever key the
  // matched route declared, so the two patterns can be spelled correctly without
  // a second copy of the body.
  const workspaceUsageHandler = async (
    request: FastifyRequest<{
      Params: { projectId?: string; workspaceId?: string };
      Querystring: { limit?: string };
    }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
      const raw = parseInt(request.query.limit ?? '50', 10);
      const limit = Math.min(Math.max(Number.isFinite(raw) ? raw : 50, 1), 200);
      const projectId = request.params.workspaceId ?? request.params.projectId!;
      const userId = request.userId;

      const [generations, totals, byModel, byStage, creditsTotal] = await Promise.all([
        usageSvc.getProjectGenerations(projectId, userId, limit),
        usageSvc.getProjectTotals(projectId, userId),
        usageSvc.getProjectModelBreakdown(projectId, userId),
        usageSvc.getProjectStageBreakdown(projectId, userId),
        usageSvc.getProjectCreditsCharged(projectId, userId),
      ]);

      const billingByGeneration = await usageSvc.getBilledCreditsForGenerations(
        projectId,
        userId ?? null,
        generations,
      );

      const generationsOut = generations.map((g: GenerationUsageSummary) => ({
        generationId: g.generationId,
        isRefinement: g.isRefinement,
        numCalls: g.numCalls,
        promptTokens: g.promptTokens,
        completionTokens: g.completionTokens,
        totalTokens: g.totalTokens,
        // Provider cost for THIS generation — SQL-summed decimal string.
        costUsd: g.costUsd,
        firstCallAt: g.firstCallAt,
        lastCallAt: g.lastCallAt,
        // Credits charged for THIS generation — best-effort correlation (see module doc).
        billing: withCorrelationNote(
          billingByGeneration.get(g.generationId) ?? { ...UNMATCHED_BILLING },
        ),
      }));

      return reply.send({
        projectId,
        // Provider cost across every generation. Null iff the project has no
        // ledger rows at all — render "no data recorded", not "$0.00".
        totals: totals.hasData
          ? {
              numGenerations: totals.numGenerations,
              numCalls: totals.numCalls,
              inputTokens: totals.inputTokens,
              cachedInputTokens: totals.cachedInputTokens,
              cacheCreationTokens: totals.cacheCreationTokens,
              outputTokens: totals.completionTokens,
              promptTokens: totals.promptTokens,
              completionTokens: totals.completionTokens,
              totalTokens: totals.totalTokens,
              costUsd: totals.costUsd,
            }
          : null,
        // Credits charged across the whole project — EXACT (no correlation
        // needed at this scope; every usage_events row for the project counts).
        billingTotals:
          creditsTotal.numEvents > 0
            ? { creditsCharged: creditsTotal.creditsCharged, numEvents: creditsTotal.numEvents }
            : null,
        byStage,
        byModel,
        generations: generationsOut,
      });
  };

  fastify.get<{ Params: { workspaceId: string }; Querystring: { limit?: string } }>(
    '/workspaces/:workspaceId',
    { preHandler: [fastify.authenticate] },
    workspaceUsageHandler,
  );

  fastify.get<{ Params: { projectId: string }; Querystring: { limit?: string } }>(
    '/projects/:projectId',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      if (!reply.raw.headersSent) {
        void reply.header('Deprecation', 'true');
        void reply.header(
          'Link',
          `<${request.url.replace('/usage/projects/', '/usage/workspaces/')}>; rel="successor-version"`,
        );
      }
      return workspaceUsageHandler(request, reply);
    },
  );

  // Browser dashboard. The shell carries NO data and needs no auth; it fetches the
  // user-scoped JSON above using a Bearer token the operator pastes (kept in this
  // tab's sessionStorage only).
  fastify.get('/view', async (_request, reply) => reply.type('text/html').send(USAGE_VIEW_HTML));
}

const USAGE_VIEW_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>LLM usage — per-call ledger</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 1.25rem; }
  h1 { font-size: 1.1rem; margin: 0 0 .75rem; }
  .bar { display: flex; gap: .5rem; flex-wrap: wrap; align-items: center; margin-bottom: 1rem; }
  input { padding: .4rem .55rem; border: 1px solid #8884; border-radius: 6px; font: inherit; }
  input#token { width: 22rem; max-width: 60vw; }
  button { padding: .45rem .8rem; border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; font: inherit; }
  .cards { display: flex; gap: .75rem; flex-wrap: wrap; margin-bottom: 1rem; }
  .card { border: 1px solid #8883; border-radius: 8px; padding: .6rem .9rem; min-width: 8rem; }
  .card b { display: block; font-size: 1.15rem; }
  .card span { color: #888; font-size: .8rem; }
  .card.credits { border-color: #7c3aed66; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: .35rem .6rem; border-bottom: 1px solid #8882; white-space: nowrap; }
  th { position: sticky; top: 0; background: Canvas; cursor: default; }
  td.num, th.num { text-align: right; }
  .muted { color: #888; }
  #err { color: #dc2626; margin: .5rem 0; white-space: pre-wrap; }
  .wrap { overflow: auto; max-height: 65vh; border: 1px solid #8882; border-radius: 8px; }
  h2 { font-size: .95rem; margin: 1rem 0 .4rem; }
</style></head>
<body>
  <h1>LLM usage — per-call ledger</h1>
  <div class="bar">
    <input id="token" placeholder="Bearer access token" />
    <input id="gen" placeholder="generationId" />
    <button id="go">Load</button>
    <span class="muted">scoped to your user · per-call detail from OpenRouter</span>
  </div>
  <div id="err"></div>
  <div id="noData" hidden class="muted">No data recorded for this generation (no ledger rows).</div>
  <div class="cards" id="cards"></div>
  <h2 id="bsTitle" hidden>By stage</h2>
  <div class="wrap" id="bsWrap" hidden><table id="bs"></table></div>
  <h2 id="bmTitle" hidden>By model</h2>
  <div class="wrap" id="bmWrap" hidden><table id="bm"></table></div>
  <h2 id="callsTitle" hidden>Calls</h2>
  <div class="wrap" id="callsWrap" hidden><table id="calls"></table></div>
<script>
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => (n ?? 0).toLocaleString();
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  // Restore token (this tab only) + prefill gen from ?gen=.
  $('token').value = sessionStorage.getItem('md_token') || '';
  const qp = new URLSearchParams(location.search);
  if (qp.get('gen')) $('gen').value = qp.get('gen');
  function table(el, cols, rows) {
    el.innerHTML = '<thead><tr>' + cols.map((c) => '<th class="' + (c.num ? 'num' : '') + '">' + esc(c.label) + '</th>').join('') + '</tr></thead><tbody>' +
      rows.map((r) => '<tr>' + cols.map((c) => '<td class="' + (c.num ? 'num' : '') + '">' + esc(c.fmt ? c.fmt(r[c.key]) : r[c.key]) + '</td>').join('') + '</tr>').join('') + '</tbody>';
  }
  async function load() {
    $('err').textContent = '';
    $('noData').hidden = true;
    const token = $('token').value.trim();
    const gen = $('gen').value.trim();
    if (!token || !gen) { $('err').textContent = 'Enter a token and a generationId.'; return; }
    sessionStorage.setItem('md_token', token);
    let data;
    try {
      const res = await fetch('/usage/generations/' + encodeURIComponent(gen), { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) { $('err').textContent = 'HTTP ' + res.status + ' — ' + (await res.text()); return; }
      data = await res.json();
    } catch (e) { $('err').textContent = String(e); return; }
    if (data.hasData === false || !data.totals) {
      $('cards').innerHTML = '';
      $('bsTitle').hidden = $('bsWrap').hidden = true;
      $('bmTitle').hidden = $('bmWrap').hidden = true;
      $('callsTitle').hidden = $('callsWrap').hidden = true;
      $('noData').hidden = false;
      return;
    }
    const t = data.totals || {};
    const b = data.billing || {};
    $('cards').innerHTML =
      '<div class="card"><b>' + fmt(t.numCalls) + '</b><span>calls</span></div>' +
      '<div class="card"><b>$' + esc(t.costUsd) + '</b><span>provider cost (USD)</span></div>' +
      '<div class="card credits"><b>' + (b.matched ? fmt(b.creditsCharged) + (b.ambiguous ? ' *' : '') : '—') + '</b><span>credits charged' + (b.matched ? '' : ' (unmatched)') + '</span></div>' +
      '<div class="card"><b>' + fmt(t.totalTokens) + '</b><span>total tokens</span></div>' +
      '<div class="card"><b>' + fmt(t.promptTokens) + '</b><span>prompt</span></div>' +
      '<div class="card"><b>' + fmt(t.completionTokens) + '</b><span>completion</span></div>';
    $('bsTitle').hidden = $('bsWrap').hidden = false;
    table($('bs'),
      [ {key:'stage',label:'stage'}, {key:'calls',label:'calls',num:true,fmt:fmt}, {key:'totalTokens',label:'tokens',num:true,fmt:fmt}, {key:'costUsd',label:'cost $',num:true} ],
      data.byStage || []);
    $('bmTitle').hidden = $('bmWrap').hidden = false;
    table($('bm'),
      [ {key:'model',label:'model'}, {key:'calls',label:'calls',num:true,fmt:fmt}, {key:'totalTokens',label:'tokens',num:true,fmt:fmt}, {key:'costUsd',label:'cost $',num:true} ],
      data.byModel || []);
    $('callsTitle').hidden = $('callsWrap').hidden = false;
    table($('calls'),
      [ {key:'call_index',label:'#',num:true}, {key:'agent',label:'agent'}, {key:'stage',label:'stage'},
        {key:'provider',label:'gateway'}, {key:'model',label:'model asked'},
        {key:'provider_name',label:'served by'}, {key:'served_model',label:'served model'},
        {key:'prompt_tokens',label:'prompt',num:true,fmt:fmt}, {key:'cached_input_tokens',label:'cached',num:true,fmt:fmt},
        {key:'completion_tokens',label:'completion',num:true,fmt:fmt}, {key:'total_tokens',label:'total',num:true,fmt:fmt},
        {key:'cost_usd',label:'cost $',num:true}, {key:'cost_source',label:'cost from'},
        {key:'provider_gen_id',label:'provider id'}, {key:'latency_ms',label:'ms',num:true,fmt:fmt},
        {key:'finish_reason',label:'finish'}, {key:'is_fallback',label:'fallback'}, {key:'call_ts',label:'ts'} ],
      data.calls || []);
  }
  $('go').addEventListener('click', load);
  $('gen').addEventListener('keydown', (e) => { if (e.key === 'Enter') load(); });
  if ($('token').value && $('gen').value) load();
</script>
</body></html>`;
