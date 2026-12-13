import { CliCancelledError } from "./subprocess.js";
import { excerpt, parseStructuredText, repairInstruction, structuredOutputInstruction } from "./json.js";
import { addUsage, LlmCallError, reserveRepair, trackCall, zeroUsage, type CallIdentity } from "./ledger.js";
import type {
  GenerateStructuredOptions, GenerateTextOptions, LedgerSink, LlmProvider, LlmResult, LlmUsage, ModelTier, LocalProviderName,
} from "./types.js";

export interface CliCompletion {
  text: string;
  engine: string;
  model: string;
  usage: LlmUsage;
}

/** Shared validation, repair and accounting for non-interactive local model calls. */
export abstract class LocalCliProvider implements LlmProvider {
  protected constructor(readonly name: "cli" | LocalProviderName, private readonly ledger?: LedgerSink) {}

  protected abstract identity(tier?: ModelTier): CallIdentity;
  protected abstract complete(opts: GenerateTextOptions): Promise<CliCompletion>;

  private async attempt(opts: GenerateTextOptions, spent: LlmUsage): Promise<CliCompletion> {
    try {
      return await this.complete(opts);
    } catch (err) {
      if (err instanceof LlmCallError) {
        throw new LlmCallError(err.message, {
          kind: err.kind, provider: this.name, engine: err.engine, model: err.model,
          usage: addUsage(spent, err.usage), rawText: err.rawText, cause: err,
        });
      }
      const cancelled = err instanceof CliCancelledError || opts.signal?.aborted;
      throw new LlmCallError(cancelled ? "CLI request was cancelled" : err instanceof Error ? err.message : String(err), {
        kind: cancelled ? "cancelled" : "process", ...this.identity(opts.tier), usage: spent, cause: err,
      });
    }
  }

  generateText(opts: GenerateTextOptions): Promise<LlmResult<string>> {
    return trackCall(this.ledger, opts.meta, this.identity(opts.tier), async () => {
      const r = await this.attempt(opts, zeroUsage());
      return { data: r.text, rawText: r.text, provider: this.name, engine: r.engine, model: r.model, usage: r.usage };
    }, r => r);
  }

  generateStructured<T>(opts: GenerateStructuredOptions<T>): Promise<LlmResult<T>> {
    return trackCall(this.ledger, opts.meta, this.identity(opts.tier), async () => {
      const requested = opts.maxRepairs ?? 1;
      const maxRepairs = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 1;
      const base = [opts.prompt, structuredOutputInstruction(opts.schemaName, opts.schema)].join("\n\n");
      let prompt = base;
      let usage = zeroUsage();
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) await reserveRepair(this.ledger, opts.meta, usage);
        const r = await this.attempt({ ...opts, prompt }, usage);
        usage = addUsage(usage, r.usage);
        const parsed = parseStructuredText(r.text, opts.schema);
        if (parsed.ok) {
          return { data: parsed.data, rawText: r.text, provider: this.name, engine: r.engine, model: r.model, usage };
        }
        if (attempt >= maxRepairs) {
          throw new LlmCallError(
            `${opts.schemaName}: output failed validation after ${attempt + 1} attempt(s): ${excerpt(parsed.error, 1000)}`,
            { kind: "validation", provider: this.name, engine: r.engine, model: r.model, usage, rawText: r.text },
          );
        }
        prompt = [base, repairInstruction(opts.schemaName, parsed.error, r.text)].join("\n\n");
      }
    }, r => r);
  }
}

/** Common actionable failures across the vendors' plain and JSON error envelopes. */
export function cliFailureHint(provider: LocalProviderName, detail: string): { kind: "auth" | "rate_limited"; message: string } | undefined {
  const needsLogin = /not (?:logged|signed) in|unauthenticated|authentication required|login required|please (?:log ?in|sign in|run \/login)|auth(?:entication)? method|invalid(?:[_ -]api[_ -]key|.{0,30}api key)|401 unauthorized|failed to refresh.{0,30}token|refresh token.{0,40}expired/i;
  if (needsLogin.test(detail)) {
    const command = provider === "claude" ? "claude auth login" : provider === "codex" ? "codex login" : "gemini";
    return { kind: "auth", message: `Sign in with \`${command}\` on the machine running the worker.` };
  }
  if (/rate[_ -]?limit(?:ed| exceeded|[_ -]error)|quota.{0,24}exceed|(?:usage|spending) limit.{0,20}(?:reached|exceed)|too many requests|resource_exhausted|\b429\b/i.test(detail)) {
    return { kind: "rate_limited", message: `${provider} reports a usage limit. Check the worker account's available quota and retry when the limit resets.` };
  }
}
