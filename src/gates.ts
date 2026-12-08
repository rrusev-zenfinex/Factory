import type { Plan, RiskTrigger } from './domain.js';

/** Why a plan needs a human before building (spec §6). Empty array = no gate. */
export interface GateRules {
  /** Triggers that always require a human. */
  requireHumanFor: RiskTrigger[];
  /** Compute cross_service / breaking_contract from the plan itself, not only from planner claims. */
  deriveFromPlan: boolean;
}

export const DEFAULT_GATE_RULES: GateRules = {
  requireHumanFor: ['auth', 'breaking_contract', 'cross_service', 'dependencies', 'infra_iam_prod', 'migrations_secrets'],
  deriveFromPlan: true,
};

export function evaluateGates(plan: Pick<Plan, 'tasks' | 'contracts' | 'risk'>, rules: GateRules = DEFAULT_GATE_RULES): string[] {
  const triggers = new Set<RiskTrigger>(plan.risk.triggers);
  if (rules.deriveFromPlan) {
    if (new Set(plan.tasks.map((t) => t.service)).size > 1) triggers.add('cross_service');
    if (plan.contracts.some((c) => c.change === 'breaking')) triggers.add('breaking_contract');
  }
  return [...triggers].filter((t) => rules.requireHumanFor.includes(t));
}
