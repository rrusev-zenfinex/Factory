import { isAbsolute, relative, resolve } from 'node:path';
import { query, type CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentUsage, RoleSpec } from './agents.js';

/** Thrown for failures that make a run unrecoverable (maps to the `failed` state). */
export class FatalRunError extends Error {}

// ---------- tool policy (least privilege, enforced by the orchestrator, not by prompt) ----------
export interface ToolPolicy {
  /** The only directory the agent may read or write. Everything else is denied. */
  root: string;
  canWrite: boolean;
  /** Bash is allowed only if the command starts with one of these prefixes (e.g. "dotnet test"). Empty = no Bash. */
  bashPrefixes: string[];
}

const BASH_FORBIDDEN = /[;&|<>`$\n\r]|\.\./;
/** PowerShell also evaluates (...) sub-expressions, {...} script blocks and @(...) / @{...} inside arguments. */
const POWERSHELL_FORBIDDEN = /[(){}@]/;

export function insideRoot(root: string, p: string): boolean {
  const rel = relative(resolve(root).toLowerCase(), resolve(root, p).toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export type Decision = { behavior: 'allow' } | { behavior: 'deny'; message: string };

/** Pure decision function, unit-tested. `canUseTool` below adapts it to the SDK callback. */
export function decide(tool: string, input: Record<string, unknown>, policy: ToolPolicy): Decision {
  const deny = (message: string): Decision => ({ behavior: 'deny', message });
  const pathArgs = ['file_path', 'path', 'notebook_path'].map((k) => input[k]).filter((v): v is string => typeof v === 'string');

  switch (tool) {
    case 'Read':
    case 'Glob':
    case 'Grep': {
      for (const p of pathArgs) if (!insideRoot(policy.root, p)) return deny(`${tool}: path outside the workspace is not allowed`);
      const pattern = typeof input.pattern === 'string' ? input.pattern : '';
      if (tool === 'Glob' && (isAbsolute(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern))) return deny('Glob: pattern must stay inside the workspace');
      return { behavior: 'allow' };
    }
    case 'Write':
    case 'Edit':
    case 'MultiEdit': {
      if (!policy.canWrite) return deny(`${tool}: this role is read-only`);
      for (const p of pathArgs) if (!insideRoot(policy.root, p)) return deny(`${tool}: path outside the workspace is not allowed`);
      if (pathArgs.some((p) => /(^|[\\/])\.git([\\/]|$)/i.test(p))) return deny(`${tool}: .git is off limits`);
      return { behavior: 'allow' };
    }
    // On Windows without Git Bash the SDK offers PowerShell instead of Bash; the same allowlist applies to both.
    case 'Bash':
    case 'PowerShell': {
      const cmd = typeof input.command === 'string' ? input.command.trim() : '';
      if (!policy.bashPrefixes.length) return deny(`${tool} is not available to this role`);
      if (BASH_FORBIDDEN.test(cmd) || (tool === 'PowerShell' && POWERSHELL_FORBIDDEN.test(cmd))) return deny(`${tool}: chaining, redirection, substitution, sub-expressions and ".." are not allowed`);
      if (!policy.bashPrefixes.some((p) => cmd === p || cmd.startsWith(p + ' '))) {
        return deny(`${tool}: only these commands are allowed: ${policy.bashPrefixes.join(' | ')}`);
      }
      return { behavior: 'allow' };
    }
    default:
      return deny(`${tool} is not available to this role`);
  }
}

export function canUseToolFor(policy: ToolPolicy): CanUseTool {
  return async (tool, input) => {
    const d = decide(tool, input, policy);
    return d.behavior === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: d.message };
  };
}

/** Supplies extra, user-defined system-prompt text for a role (Skills page). Read on every call, so edits apply at once. */
let skillProvider: ((roleName: string) => string) | undefined;
export const setSkillProvider = (fn: ((roleName: string) => string) | undefined): void => {
  skillProvider = fn;
};

// ---------- one structured-output agent call (retry once on schema failure) ----------
export interface SdkRun<T> {
  role: RoleSpec;
  cwd: string;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  policy: ToolPolicy;
  model?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
}

export interface SdkResult<T> {
  output: T;
  usage: AgentUsage;
  raw: string;
}

export async function runSdkAgent<T>(o: SdkRun<T>): Promise<SdkResult<T>> {
  // The CLI's schema validator doesn't know zod's `$schema` (2020-12) URI, so drop it.
  const { $schema: _omit, ...jsonSchema } = z.toJSONSchema(o.schema) as Record<string, unknown>;

  async function once(extra?: string): Promise<{ ok?: SdkResult<T>; error?: string; usage: AgentUsage }> {
    const q = query({
      prompt: extra ? `${o.prompt}\n\n# Your previous output failed validation. Fix these errors and return corrected JSON:\n${extra}` : o.prompt,
      options: {
        cwd: o.cwd,
        model: o.model ?? o.role.model,
        systemPrompt: o.system + (skillProvider?.(o.role.name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())) ?? ''),
        tools: o.role.tools, // which built-ins exist at all
        allowedTools: [], // nothing is auto-approved; every call goes through canUseTool
        canUseTool: canUseToolFor(o.policy),
        permissionMode: 'default',
        settingSources: [], // ignore user/project settings, hooks, CLAUDE.md: reproducible behaviour
        persistSession: false,
        maxTurns: o.maxTurns ?? 60,
        maxBudgetUsd: o.maxBudgetUsd ?? 3,
        outputFormat: { type: 'json_schema', schema: jsonSchema },
      },
    });
    for await (const msg of q) {
      if (msg.type !== 'result') continue;
      const usage: AgentUsage = { tokensIn: msg.usage?.input_tokens, tokensOut: msg.usage?.output_tokens, costUsd: msg.total_cost_usd };
      if (msg.subtype !== 'success') throw new FatalRunError(`${o.role.name} session ended with ${msg.subtype}`);
      const parsed = o.schema.safeParse(msg.structured_output);
      const raw = JSON.stringify(msg.structured_output);
      return parsed.success ? { ok: { output: parsed.data, usage, raw }, usage } : { error: z.prettifyError(parsed.error), usage };
    }
    throw new FatalRunError(`${o.role.name} session produced no result message`);
  }

  const first = await once();
  if (first.ok) return first.ok;
  const second = await once(first.error);
  if (!second.ok) throw new FatalRunError(`${o.role.name} output failed validation twice:\n${second.error}`);
  return {
    ...second.ok,
    usage: {
      tokensIn: (first.usage.tokensIn ?? 0) + (second.usage.tokensIn ?? 0),
      tokensOut: (first.usage.tokensOut ?? 0) + (second.usage.tokensOut ?? 0),
      costUsd: (first.usage.costUsd ?? 0) + (second.usage.costUsd ?? 0),
    },
  };
}
