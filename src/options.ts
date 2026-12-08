import { z } from 'zod';
import { RiskTrigger } from './domain.js';

/** Per-run options: chosen when a work item is started (CLI flags or the dashboard) and persisted with the run. */
export const RunOptionsSchema = z.object({
  /** Really push, open the PR, post the review, wait for CI and merge. Off = dry run. */
  createPr: z.boolean().default(false),
  /** Always stop for a human to approve (or ask changes to) the plan before building, whatever its risk. */
  reviewPlan: z.boolean().default(false),
  /** Canned agents (except the planner): nothing is implemented, tested, reviewed or merged. For experiments. */
  stubs: z.boolean().default(false),
  /** Run this stage, record its transition, then stop. */
  stopAfter: z.string().nullable().default(null),
  /** Soft budget override for this run (USD). Null = use the global default. */
  budgetUsd: z.number().positive().nullable().default(null),
  /** Model override for every role. Null = per-role defaults from settings. */
  model: z.string().nullable().default(null),
});
export type RunOptions = z.infer<typeof RunOptionsSchema>;
export const defaultRunOptions = (): RunOptions => RunOptionsSchema.parse({});

export const ROLE_NAMES = ['planner', 'implementer', 'tester', 'arbiter', 'reviewer', 'uiTester', 'uxExpert'] as const;

/** Global, dashboard-editable settings. Stored as JSON in the factory database. */
export const SettingsSchema = z.object({
  /** Repositories the factory may work on. Work items pick one of these by name. */
  targets: z.array(z.object({ name: z.string().min(1).max(64), path: z.string().min(1).max(1024) })).max(50).default([]),
  defaults: z
    .object({
      createPr: z.boolean().default(false),
      /** Default for new work items: review the plan with me before building. */
      reviewPlan: z.boolean().default(true),
      budgetUsd: z.number().positive().default(5),
    })
    .default({ createPr: false, reviewPlan: true, budgetUsd: 5 }),
  /** Max failed rounds per loop before escalating to a human. */
  caps: z
    .object({
      integration: z.number().int().min(1).max(10).default(2),
      gates: z.number().int().min(1).max(10).default(2),
      review: z.number().int().min(1).max(10).default(2),
      ui: z.number().int().min(1).max(10).default(2),
      ci: z.number().int().min(1).max(10).default(2),
    })
    .default({ integration: 2, gates: 2, review: 2, ui: 2, ci: 2 }),
  /** Plan risk triggers that always require a human before building. */
  gateRules: z
    .object({
      requireHumanFor: z.array(RiskTrigger).default(['auth', 'breaking_contract', 'cross_service', 'dependencies', 'infra_iam_prod', 'migrations_secrets']),
    })
    .default({ requireHumanFor: ['auth', 'breaking_contract', 'cross_service', 'dependencies', 'infra_iam_prod', 'migrations_secrets'] }),
  /** Model id per role; empty = built-in default for that role. */
  models: z.partialRecord(z.enum(ROLE_NAMES), z.string().max(100)).default({}),
  /** When false the worker takes no new items from the queue (running work is not interrupted). */
  workerEnabled: z.boolean().default(true),
});
export type Settings = z.infer<typeof SettingsSchema>;
export const defaultSettings = (): Settings => SettingsSchema.parse({});

/** A reusable instruction block added to one role's system prompt (Skills page). */
export const SkillSchema = z.object({
  role: z.enum(ROLE_NAMES),
  name: z.string().min(1).max(100),
  instructions: z.string().min(1).max(20_000),
  enabled: z.boolean().default(true),
});
export type Skill = z.infer<typeof SkillSchema>;
export const SkillListSchema = z.array(SkillSchema).max(200);
