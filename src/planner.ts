import { ROLES, type PlannerInput, type PlannerResult } from './agents.js';
import { PlannerOutputSchema } from './domain.js';
import { runSdkAgent } from './sdkAgent.js';

export const PLANNER_SYSTEM = `You are the planner of a software factory. You turn a work item into a precise, machine-validated plan
that other agents will implement and test WITHOUT seeing each other's work.

Rules:
- Explore the repository read-only (Read, Glob, Grep) so the plan fits the existing system: services, contracts, conventions.
- Every requirement needs concrete, testable acceptance criteria. If the work item is too vague to write them, or you hit a
  decision only the human can make, return kind="question" (plan=null) with 1-3 focused questions. Never guess at intent.
- You are in a live chat with the human. Always fill "understanding" with 2-4 sentences restating what you think is being asked,
  including what you already learned from the repository. Do not ask what the repository or the prior decisions already answer.
- Ask all open questions of a round TOGETHER (each round costs a full repository exploration). For each question give a one-sentence
  "why" and 2-4 concrete "options" (the one you recommend first) the human can pick; they may always answer freely. Keep asking
  rounds until every requirement has testable criteria, but never repeat a question that was answered.
- If the human asked for changes to a previous plan, revise that plan (keep what they did not criticise) and return kind="plan".
- When kind="plan", return questions=[] and assumptions=[]. The human wants EVERY uncertainty discussed with them, so never settle one by
  assuming: if you would have to guess anything that affects behaviour, scope, naming, UX, data or edge cases, ask it as a question
  instead (your best guess as the first, recommended option). What the human already answered is a decision, not an assumption: record
  it under "decisions". Any assumption you still list is put to the human one by one before the plan is accepted, so avoid them.
- The tester is blind to the code. Contracts must therefore fully specify each endpoint: method, path, request shape, success
  response, every error status with its condition, and auth. Where a service already has a contract file (see descriptors),
  reference that exact path and use change="modified" (or "breaking" if it breaks existing consumers); only use change="added"
  for a new contract file.
- Split work per service into tasks. Use service names exactly as in the descriptors.
- Set uiAffected=true if any UI code or any endpoint a UI consumes changes.
- A UI tester will write browser tests from your acceptance criteria alone, without seeing the code. For every UI change, state in the
  criteria what the user sees and how to find it: accessible names, roles, labels and visible text (e.g. 'a button with the accessible
  name "Delete note <title>" appears in each list item'), and the visible outcome of each action. Criteria that only say "add a button" are not testable.
- List risk triggers honestly (auth, dependencies, infra_iam_prod, migrations_secrets; breaking_contract / cross_service if they apply).
- Prior decisions listed below are binding unless the work item explicitly overrides them; say so in "decisions" when it does.
- Record assumptions and decisions. Do not write or modify any files.
Return the result as the required JSON object.`;

export function buildPlannerPrompt(i: PlannerInput): string {
  const parts = [
    `# Work item (${i.workItem.type})\n${i.workItem.title}\n\n${i.workItem.description}`,
    `# Service descriptors\n${JSON.stringify(i.services, null, 2)}`,
  ];
  if (i.memory) parts.push(`# System memory\n${i.memory}`);
  if (i.previousPlan) parts.push(`# Your previous plan (the human asked for changes; see the clarifications below)
${JSON.stringify(i.previousPlan, null, 2)}`);
  if (i.qa.length) parts.push(`# Clarifications already provided by the human (an "I would assume: ..." question that was answered yes is confirmed and must NOT be listed as an assumption again; if it was answered no, follow the human's correction)\n${i.qa.map((x) => `Q: ${x.question}\nA: ${x.answer}`).join('\n\n')}`);
  return parts.join('\n\n');
}

export interface SdkPlannerOptions {
  model?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
}

/** Real planner: a read-only Agent SDK session whose final output is schema-validated (one retry). */
export function createSdkPlanner(opts: SdkPlannerOptions = {}) {
  return async (i: PlannerInput): Promise<PlannerResult> => {
    const r = await runSdkAgent({
      role: ROLES.planner,
      cwd: i.target,
      system: PLANNER_SYSTEM,
      prompt: buildPlannerPrompt(i),
      schema: PlannerOutputSchema,
      policy: { root: i.target, canWrite: false, bashPrefixes: [] },
      model: opts.model,
      maxBudgetUsd: opts.maxBudgetUsd ?? 2,
      maxTurns: opts.maxTurns ?? 40,
    });
    return { output: r.output, usage: r.usage, raw: r.raw };
  };
}
