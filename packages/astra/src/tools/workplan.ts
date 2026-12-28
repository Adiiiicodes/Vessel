// `submit_plan` (docs/astra-rebuild/24 D1, flag `orchestration.plan`): the build agent hands the harness a WorkPlan as its first act.
// The harness validates it deterministically and answers with the problems to fix, or accepts it, writes the stubs and stores it on the
// session, where every forked worker inherits it through the history. Tool text is part of the frozen prefix: keep it stable.
import { getLog } from '../log/logger.js';
import type { SessionOps } from '../session/ops.js';
import { acceptPlan, emitAstra } from '../workplan/accept.js';
import { SCHEMA_URI } from './schema.js';
import type { JsonSchema, ToolDefinition } from './types.js';

export const SUBMIT_PLAN_ID = 'submit_plan';
/** a plan may be corrected twice; the third invalid submission closes the tool and the build goes on without a plan */
export const MAX_PLAN_ATTEMPTS = 3;

const str = (description?: string): JsonSchema => ({ type: 'string', ...(description ? { description } : {}) });
const strs = (description?: string): JsonSchema => ({ type: 'array', items: { type: 'string' }, ...(description ? { description } : {}) });
const obj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({ type: 'object', properties, required });

const probe: JsonSchema = {
  type: 'object',
  description: 'Acceptance check inside the unit\'s own files: kind file {path,minBytes?} | export {file,symbol} | text {file,includes} | route {path} | no-stub {file}',
  properties: { kind: { type: 'string', enum: ['file', 'export', 'text', 'route', 'no-stub'] }, path: str(), file: str(), symbol: str(), includes: str(), minBytes: { type: 'integer' } },
  required: ['kind'],
};

const unit = obj(
  {
    id: str('kebab-case, unique'),
    title: str(),
    kind: { type: 'string', enum: ['page', 'section', 'screen', 'feature', 'backend-module'] },
    route: str("route the unit serves, e.g. '/menu'"),
    owns: strs('exact file paths or globs relative to the project directory; the entry file first; disjoint from every other unit and the foundation'),
    exports: { type: 'array', description: 'what the parent page imports from this unit', items: obj({ file: str(), symbol: str() }, ['file', 'symbol']) },
    reads: strs('informational'),
    brief: str('at most 600 characters: what the unit says or does, content to include, data it uses'),
    estOutputTokens: { type: 'integer', description: 'your estimate of the tokens needed to write the unit' },
    dependsOn: strs('unit ids; avoid, at most 2 waves'),
    probes: { type: 'array', items: probe },
  },
  ['id', 'title', 'kind', 'owns', 'brief', 'estOutputTokens'],
);

const PARAMS: JsonSchema = {
  $schema: SCHEMA_URI,
  ...obj(
    {
      version: { type: 'integer', enum: [1] },
      lane: { type: 'string', enum: ['web', 'mobile', 'dual-web', 'dual-mobile'] },
      summary: strs('3 to 6 short lines for the user'),
      design: obj({ direction: str(), tokensFile: str(), designDoc: str() }, ['direction', 'tokensFile', 'designDoc']),
      foundation: obj(
        {
          owns: strs('globs of the files you build yourself first: layout, tokens, navigation, shared components, schema, config'),
          tasks: strs(),
          sharedComponents: { type: 'array', items: obj({ file: str(), exports: strs() }, ['file', 'exports']) },
          deps: strs('packages the template already ships; nothing can be installed'),
        },
        ['owns'],
      ),
      contract: obj({ entities: { type: 'array', items: obj({ name: str(), fields: { type: 'object', additionalProperties: { type: 'string' } } }, ['name', 'fields']) }, apiContractPath: str() }, ['entities']),
      units: { type: 'array', description: '1 to 12 units, each written by one worker from a copy of this conversation', items: unit },
      integration: obj({ owns: strs('wiring files only you may touch afterwards (package.json, root layout, route manifests)'), checks: strs() }, []),
    },
    ['version', 'lane', 'design', 'foundation', 'units', 'integration'],
  ),
};

const DESCRIPTION = [
  'Submit the work plan for a build that has several pages or screens, before you write any file.',
  'Split the work into units with DISJOINT files (one page, section, screen or backend module each) and say what the shared foundation is (layout, design tokens, navigation, shared components, schema, config).',
  'The harness checks the plan and answers with the problems to fix, or accepts it and creates a stub for every unit entry file so imports and routes resolve.',
  'After acceptance, build the foundation yourself first. Units are then written in parallel by workers that start from a copy of this conversation, so every decision the workers need (tokens, layout, nav, shared components, data shape) must already be in the foundation.',
  'Keep estimates honest: they decide whether the work is split at all. package.json, lockfiles, tsconfig, framework configs and the schema belong to the foundation, never to a unit.',
].join('\n');

const done = (text: string): { title: string; output: string; metadata: Record<string, unknown> } => ({ title: SUBMIT_PLAN_ID, output: text, metadata: {} });

export function createSubmitPlanTool(deps: { ops: SessionOps; maxWorkers: number }): ToolDefinition {
  const attempts = new Map<string, number>();
  return {
    id: SUBMIT_PLAN_ID,
    description: DESCRIPTION,
    jsonSchema: PARAMS,
    run(raw, ctx) {
      const { ops } = deps;
      const session = ops.store.requireSession(ctx.sessionID);
      if (session.metadata?.['role'] === 'worker') return Promise.reject(new Error('You are a worker: the plan is fixed. Write only the files assigned to you.'));
      if (ops.store.listChildren(session.id).some((c) => c.metadata?.['forkId'] !== undefined)) {
        return Promise.reject(new Error('Workers already started from the current plan; it cannot be replaced.'));
      }
      const used = attempts.get(session.id) ?? 0;
      if (used >= MAX_PLAN_ATTEMPTS) return Promise.resolve(done('The plan window is closed. Build the whole project yourself, without a plan.'));

      const result = acceptPlan({ ops, session, raw, maxWorkers: deps.maxWorkers });
      if (!result.ok) {
        attempts.set(session.id, used + 1);
        if (used + 1 >= MAX_PLAN_ATTEMPTS) {
          emitAstra(ops, 'astra.workplan.abandoned', { sessionID: session.id, attempts: used + 1 });
          getLog().warn('workplan.abandoned', `work plan abandoned after ${used + 1} invalid submissions`, { sessionID: session.id });
          return Promise.resolve(done(`The plan was invalid ${MAX_PLAN_ATTEMPTS} times, so it is dropped. Build the whole project yourself, without a plan.\nLast problems:\n${result.errors.map((e) => `- ${e}`).join('\n')}`));
        }
        return Promise.reject(new Error(`Plan rejected (attempt ${used + 1} of ${MAX_PLAN_ATTEMPTS}). Fix these and call submit_plan again:\n${result.errors.map((e) => `- ${e}`).join('\n')}`));
      }
      attempts.delete(session.id);
      const stubs = result.stubs.created.length > 0 ? `Stubs created for the unit entry files: ${result.stubs.created.join(', ')}.` : 'No stubs were needed.';
      const next =
        result.schedule.mode === 'fanout'
          ? `The units will be written in parallel by ${result.schedule.k} workers. Now build ONLY the foundation (the files in foundation.owns), do not write any unit file, and end your turn when the foundation is complete.`
          : 'The plan is small enough to build alone: write the foundation and then every unit yourself, replacing the stubs.';
      return Promise.resolve(done(`Plan accepted: ${result.plan.units.length} units. ${stubs}\n${next}`));
    },
  };
}
