import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ROLES, type PlannerInput, type PlannerResult } from './agents.js';
import { PlannerOutputSchema, type ServiceDescriptor } from './domain.js';
import { FatalRunError } from './runner.js';

const SYSTEM_PROMPT = `You are the planner of a software factory. You turn a work item into a precise, machine-validated plan
that other agents will implement and test WITHOUT seeing each other's work.

Rules:
- Explore the repository read-only (Read, Glob, Grep) so the plan fits the existing system: services, contracts, conventions.
- Every requirement needs concrete, testable acceptance criteria. If the work item is too vague to write them, or you hit a
  decision only the human can make, return kind="question" with ONE focused question (plan=null). Never guess at intent.
- The tester is blind to the code. Contracts must therefore fully specify each endpoint: method, path, request shape, success
  response, every error status with its condition, and auth. Where a service already has a contract file (see descriptors),
  reference that exact path and use change="modified" (or "breaking" if it breaks existing consumers); only use change="added"
  for a new contract file.
- Split work per service into tasks. Use service names exactly as in the descriptors.
- Set uiAffected=true if any UI code or any endpoint a UI consumes changes.
- List risk triggers honestly (auth, dependencies, infra_iam_prod, migrations_secrets; breaking_contract / cross_service if they apply).
- Record assumptions and decisions. Do not write or modify any files.
Return the result as the required JSON object.`;

export function buildPlannerPrompt(i: PlannerInput, validationErrors?: string): string {
  const parts = [
    `# Work item (${i.workItem.type})\n${i.workItem.title}\n\n${i.workItem.description}`,
    `# Service descriptors\n${JSON.stringify(i.services satisfies ServiceDescriptor[], null, 2)}`,
  ];
  if (i.qa.length) parts.push(`# Clarifications already provided by the human\n${i.qa.map((x) => `Q: ${x.question}\nA: ${x.answer}`).join('\n\n')}`);
  if (validationErrors) parts.push(`# Your previous output failed validation. Fix these errors and return corrected JSON:\n${validationErrors}`);
  return parts.join('\n\n');
}

export interface SdkPlannerOptions {
  model?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
}

/** Real planner: a read-only Agent SDK session whose final output is schema-validated (one retry). */
export function createSdkPlanner(opts: SdkPlannerOptions = {}) {
  // The CLI's schema validator doesn't know zod's `$schema` (2020-12) URI, so drop it.
  const { $schema: _omit, ...jsonSchema } = z.toJSONSchema(PlannerOutputSchema) as Record<string, unknown>;

  async function once(i: PlannerInput, errors?: string): Promise<{ result: PlannerResult; error?: string }> {
    const q = query({
      prompt: buildPlannerPrompt(i, errors),
      options: {
        cwd: i.target,
        model: opts.model ?? ROLES.planner.model,
        systemPrompt: SYSTEM_PROMPT,
        tools: ROLES.planner.tools,
        allowedTools: ROLES.planner.tools,
        permissionMode: 'dontAsk', // anything not allow-listed is denied; planner is read-only
        settingSources: [], // ignore user/project settings, hooks and CLAUDE.md: reproducible behaviour
        persistSession: false,
        maxTurns: opts.maxTurns ?? 40,
        maxBudgetUsd: opts.maxBudgetUsd ?? 2,
        outputFormat: { type: 'json_schema', schema: jsonSchema },
      },
    });

    for await (const msg of q) {
      if (msg.type !== 'result') continue;
      const usage = {
        tokensIn: msg.usage?.input_tokens,
        tokensOut: msg.usage?.output_tokens,
        costUsd: msg.total_cost_usd,
      };
      if (msg.subtype !== 'success') {
        throw new FatalRunError(`Planner session ended with ${msg.subtype}`);
      }
      const parsed = PlannerOutputSchema.safeParse(msg.structured_output);
      const raw = JSON.stringify(msg.structured_output);
      if (parsed.success) return { result: { output: parsed.data, usage, raw } };
      return { result: { output: undefined as never, usage, raw }, error: z.prettifyError(parsed.error) };
    }
    throw new FatalRunError('Planner session produced no result message');
  }

  return async (i: PlannerInput): Promise<PlannerResult> => {
    const first = await once(i);
    if (!first.error) return first.result;
    const second = await once(i, first.error);
    if (second.error) throw new FatalRunError(`Planner output failed validation twice:\n${second.error}`);
    // Report combined usage so cost accounting stays honest.
    const u1 = first.result.usage ?? {};
    const u2 = second.result.usage ?? {};
    return {
      ...second.result,
      usage: {
        tokensIn: (u1.tokensIn ?? 0) + (u2.tokensIn ?? 0),
        tokensOut: (u1.tokensOut ?? 0) + (u2.tokensOut ?? 0),
        costUsd: (u1.costUsd ?? 0) + (u2.costUsd ?? 0),
      },
    };
  };
}
