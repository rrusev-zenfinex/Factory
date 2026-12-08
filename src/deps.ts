import { resolve } from 'node:path';
import { Memory } from './memory.js';
import { notifierFromEnv } from './notify.js';
import type { RunOptions, Settings } from './options.js';
import { DryRunPrService, GhPrService } from './pr.js';
import { createSdkPlanner } from './planner.js';
import { createRealAgents } from './realAgents.js';
import type { Deps } from './runner.js';
import { setSkillProvider } from './sdkAgent.js';
import { SettingsStore } from './settings.js';
import { createStubAgents } from './stubs.js';
import type { Store } from './store.js';
import { WorkspaceManager } from './workspace.js';

/**
 * Builds the runner's dependencies for one run from its persisted options and the global settings.
 * Shared by the CLI and the dashboard worker so both behave identically.
 */
export function buildDeps(
  store: Store,
  memory: Memory,
  options: RunOptions,
  settings: Settings,
  extra: { ask?: Deps['ask']; log?: Deps['log']; stopAfter?: Deps['stopAfter'] } = {},
): Deps {
  const skills = new SettingsStore(store.raw);
  setSkillProvider((role) => skills.promptFor(role));
  const effective = options.model
    ? { planner: options.model, implementer: options.model, tester: options.model, arbiter: options.model, reviewer: options.model, uiTester: options.model, uxExpert: options.model }
    : Object.fromEntries(Object.entries(settings.models).filter(([, v]) => v)); // empty string = built-in default
  const agents = options.stubs
    ? createStubAgents({}, { planner: createSdkPlanner({ model: effective.planner }) })
    : createRealAgents({
        models: effective,
        rules: (stack) => memory.acceptedRules(stack),
        onUsage: (runId, role, usage, raw) => store.addMessage(runId, role, 'out', raw, usage),
      });
  return {
    store,
    agents,
    memory,
    notifier: notifierFromEnv(),
    workspaces: new WorkspaceManager(resolve(process.env.FACTORY_WORK ?? '.work')),
    pr: options.createPr ? new GhPrService() : new DryRunPrService(),
    caps: settings.caps,
    gateRules: { ...settings.gateRules, deriveFromPlan: true },
    stopAfter: (extra.stopAfter ?? options.stopAfter ?? undefined) as Deps['stopAfter'],
    softBudgetUsd: options.budgetUsd ?? settings.defaults.budgetUsd,
    ask: extra.ask,
    log: extra.log,
  };
}
