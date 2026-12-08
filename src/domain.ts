import { z } from 'zod';

// ---------- Work item ----------
export const WorkItemSchema = z.object({
  id: z.string(),
  source: z.string(),
  type: z.enum(['feature', 'bug', 'chore']),
  title: z.string(),
  description: z.string(),
  links: z.array(z.string()),
  sourceRef: z.string().nullable(),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

// ---------- Plan (spec §7) ----------
export const RiskTrigger = z.enum([
  'auth', // authorization / permission logic or token handling
  'breaking_contract',
  'cross_service',
  'dependencies',
  'infra_iam_prod', // hard block
  'migrations_secrets', // hard block
]);
export type RiskTrigger = z.infer<typeof RiskTrigger>;

export const EndpointSchema = z.object({
  method: z.string(),
  path: z.string(),
  summary: z.string(),
  request: z.string().describe('Request body / params shape, or "none"'),
  response: z.string().describe('Success response status and shape'),
  errors: z.array(z.string()).describe('Error statuses with conditions, e.g. "404 when id unknown"'),
  auth: z.string(),
});

export const PlanBodySchema = z.object({
  summary: z.string(),
  requirements: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        acceptance: z.array(z.string()).describe('Testable acceptance criteria'),
      }),
    )
    .min(1),
  tasks: z
    .array(
      z.object({
        id: z.string(),
        service: z.string().describe('Service name exactly as in its service descriptor'),
        stack: z.string(),
        description: z.string(),
        requirements: z.array(z.string()),
        dependsOn: z.array(z.string()),
      }),
    )
    .min(1),
  contracts: z.array(
    z.object({
      service: z.string(),
      kind: z.enum(['openapi', 'grpc']),
      path: z.string().describe('Contract file path relative to repo root'),
      change: z.enum(['added', 'modified', 'breaking']),
      endpoints: z.array(EndpointSchema),
    }),
  ),
  dependencies: z.array(z.object({ service: z.string(), mode: z.enum(['stub', 'real']) })),
  uiAffected: z.boolean(),
  risk: z.object({ level: z.enum(['low', 'medium', 'high']), triggers: z.array(RiskTrigger) }),
  assumptions: z.array(z.string()),
  decisions: z.array(z.object({ title: z.string(), rationale: z.string() })),
});
export type PlanBody = z.infer<typeof PlanBodySchema>;

export const PlanSchema = PlanBodySchema.extend({
  planVersion: z.number().int().positive(),
  workItemId: z.string(),
});
export type Plan = z.infer<typeof PlanSchema>;

// What the planner agent returns: a plan, or a question for the human.
/** One clarifying question the planner puts to the human. */
export const PlannerQuestionSchema = z.object({
  text: z.string().min(1),
  /** One short sentence: why the answer matters for the plan. */
  why: z.string(),
  /** 0-4 concrete suggested answers (the recommended one first). The human may always answer freely. */
  options: z.array(z.string()).max(4),
});
export type PlannerQuestion = z.infer<typeof PlannerQuestionSchema>;

export const PlannerOutputSchema = z
  .object({
    kind: z.enum(['plan', 'question']),
    /** The planner's current understanding of the request, in a few sentences (shown in the planning chat). */
    understanding: z.string(),
    /** 1-3 questions when kind=question, otherwise empty. */
    questions: z.array(PlannerQuestionSchema).max(3),
    plan: PlanBodySchema.nullable(),
  })
  .refine((o) => (o.kind === 'plan' ? o.plan !== null : o.questions.length > 0), {
    message: 'kind=plan requires plan; kind=question requires at least one question',
  });
export type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

// ---------- Integration / review payloads ----------
export const FailureSchema = z.object({
  id: z.string(),
  request: z.string(),
  expected: z.string(),
  actual: z.string(),
  planRef: z.string(),
  cause: z.enum(['implementation', 'test', 'plan']).optional(),
});
export type Failure = z.infer<typeof FailureSchema>;

export type Finding = { severity: 'blocker' | 'major' | 'minor' | 'nit'; text: string; file?: string | null; line?: number | null };

// ---------- Service descriptor (spec §8) ----------
export const ServiceDescriptorSchema = z.object({
  name: z.string(),
  stack: z.string(),
  path: z.string(),
  commands: z.record(z.string(), z.string().nullable().optional()).default({}),
  contract: z.object({ kind: z.string(), path: z.string().optional() }).optional(),
  ports: z.array(z.number()).default([]),
  dependsOn: z.array(z.string()).default([]),
  ui: z.boolean().default(false),
});
export type ServiceDescriptor = z.infer<typeof ServiceDescriptorSchema>;
