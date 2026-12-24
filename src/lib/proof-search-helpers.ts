// Pure helpers for the parallel proof-branch search tasks in
// src/trigger/proof-search.ts. Nothing in this file touches Trigger.dev, S3, or
// a model API, so every function is unit-testable (test/proof-search.test.ts).
//
// compileCrate intentionally mirrors the private `run` runner in
// src/toolchain.ts: that file does not export it, so the spawn logic is
// duplicated here with the same environment and the shared compileTimeoutMs.
// Unlike createCompiler (which is fixed to the {expression, predicate} demo
// candidate via filesFor), compileCrate accepts arbitrary crate sources so each
// proof branch can try a different proofs/Lib.antt.

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { compileTimeoutMs, workspace } from "../toolchain.js";

export const strategySchema = z.strictObject({
  name: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/),
  // Guidance for a future LLM proof-elaboration step. Currently unused at run
  // time: the `tactic` text is compiled verbatim and AnTT alone decides pass/fail.
  prompt_hint: z.string().max(2_000).default(""),
  // AnTT proof-source fragment spliced into the proofs/Lib.antt template.
  tactic: z.string().min(1).max(16_000),
});

export type ProofStrategy = z.infer<typeof strategySchema>;

export const branchResultSchema = z.strictObject({
  strategy: strategySchema,
  passed: z.boolean(),
  diagnostics: z.string(),
  // Present only when passed is true: the exact proofs/Lib.antt that compiled.
  proof_source: z.string().optional(),
  elapsed_ms: z.number().nonnegative(),
});

export type BranchResult = z.infer<typeof branchResultSchema>;

// Built-in strategy list used when a proof-search payload omits `strategies`.
// The tactic fragments are starting points; callers can supply refined AnTT
// proof text through the `strategies` payload field.
export function defaultStrategies(): ProofStrategy[] {
  return [
    {
      name: "default_tactic",
      prompt_hint: "Use the shipped auto/default tactic unchanged.",
      tactic: "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic",
    },
    {
      name: "grind_qf-first",
      prompt_hint: "Try the quantifier-free grinding tactic before auto.",
      tactic: [
        "pub from Rattle.core.specs.Lemmas.Grind use grind_qf as default_tactic",
      ].join("\n"),
    },
    {
      name: "manual-decomposition",
      prompt_hint: "Decompose the goal with prove! checkpoints before auto.",
      tactic: [
        "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic",
        "prove! interval_lower",
        "prove! interval_upper",
      ].join("\n"),
    },
    {
      name: "alternative-invariant",
      prompt_hint: "Prove an equivalent rephrased invariant and rewrite to the spec.",
      tactic: [
        "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic",
        "pub from Rattle.core.specs.Lemmas.Rewrite use rewrite_back",
      ].join("\n"),
    },
    {
      name: "hole-driven",
      prompt_hint: "Emit ?? holes for hard subgoals and close them with auto.",
      tactic: [
        "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic",
        "??",
      ].join("\n"),
    },
  ];
}

// Returns the caller's strategies, or the defaults when the list is missing or
// empty. Duplicate strategy names are dropped keeping the first occurrence so
// every branch has a unique idempotency key and S3 cache slot.
export function resolveStrategies(strategies: readonly ProofStrategy[] | undefined): ProofStrategy[] {
  if (!strategies?.length) return defaultStrategies();
  const seen = new Set<string>();
  const resolved: ProofStrategy[] = [];
  for (const strategy of strategies) {
    if (seen.has(strategy.name)) continue;
    seen.add(strategy.name);
    resolved.push(strategy);
  }
  return resolved;
}

// Stable per-branch idempotency key: retries of the parent re-attach to the
// same in-flight or completed prove-branch runs instead of double-proving.
export function branchIdempotencyKey(runId: string, strategyName: string) {
  return `proof-branch:${runId}:${strategyName}`;
}

// Per-branch S3 cache slot; a completed branch is never re-compiled.
export function branchCacheKey(runId: string, strategyName: string) {
  return `runs/${runId}/proof-search/branches/${strategyName}.json`;
}

export function searchReportKey(runId: string) {
  return `runs/${runId}/proof-search.json`;
}

export function winnerProofKey(runId: string) {
  return `runs/${runId}/proof-search/winner.proof.antt`;
}

// Splits strategies into waves of at most `size`. The parent waits for one wave
// at a time so it can stop triggering new work as soon as a branch passes.
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("chunk size must be a positive integer");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// First-passed-wins: the branch that finished proving earliest is the winner.
// Deterministic tie-break: when elapsed_ms ties, the strategy listed first in
// the payload wins. Only AnTT/compiler output feeds this — no LLM judgement.
export function pickWinner<T extends { index: number; passed: boolean; elapsed_ms: number }>(
  outcomes: readonly T[],
): T | undefined {
  let best: T | undefined;
  for (const outcome of outcomes) {
    if (!outcome.passed) continue;
    if (!best || outcome.elapsed_ms < best.elapsed_ms ||
      (outcome.elapsed_ms === best.elapsed_ms && outcome.index < best.index)) {
      best = outcome;
    }
  }
  return best;
}

// proofs/Lib.antt template: same wrapper as filesFor in src/model.ts, with the
// strategy's tactic text in place of the fixed default_tactic import.
export function buildProofSource(strategy: ProofStrategy): string {
  return `from RattleGenerated.Prelude use ThisTarget
mod proofs ⦃this_target : ThisTarget⦄ where

${strategy.tactic.trimEnd()}
`;
}

// Builds the deterministic search report written to runs/<runId>/proof-search.json.
export function buildSearchReport(input: {
  runId: string;
  crate: string;
  fn_name: string;
  spec_source: string;
  elapsed_ms: number;
  outcomes: readonly (BranchResult & { index: number })[];
  winner: (BranchResult & { index: number }) | undefined;
}) {
  const ordered = [...input.outcomes].sort((a, b) => a.index - b.index);
  return {
    reportVersion: 1,
    runId: input.runId,
    crate: input.crate,
    fn_name: input.fn_name,
    spec_source: input.spec_source,
    decision: "AnTT compiler output only; no LLM judgement.",
    strategies: ordered.map(o => ({
      index: o.index,
      strategy: o.strategy.name,
      passed: o.passed,
      diagnostics: o.diagnostics.slice(0, 4_000),
      elapsed_ms: o.elapsed_ms,
    })),
    winner: input.winner
      ? {
        strategy: input.winner.strategy.name,
        index: input.winner.index,
        elapsed_ms: input.winner.elapsed_ms,
        proof_source: input.winner.proof_source ?? null,
      }
      : null,
    elapsed_ms: input.elapsed_ms,
  };
}

interface CommandResult {
  code: number | null;
  log: string;
  timedOut: boolean;
}

// Mirror of the private runner in src/toolchain.ts (same env, same 64 KB log
// ring buffer, same process-group kill on timeout).
const runCompiler = (argv: string[], cwd: string, timeout: number) => new Promise<CommandResult>((resolve, reject) => {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/home/ubuntu",
      USER: "ubuntu",
      LOGNAME: "ubuntu",
      LANG: "C.UTF-8",
      RATTLE_IN_CONTAINER: "1",
    },
  });
  let log = "";
  let timedOut = false;
  const record = (chunk: string) => { log = (log + chunk).slice(-64_000); };
  child.stdout!.setEncoding("utf8").on("data", record);
  child.stderr!.setEncoding("utf8").on("data", record);
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
      }
    }
  }, timeout);
  child.once("error", error => { clearTimeout(timer); reject(error); });
  child.once("close", code => { clearTimeout(timer); resolve({ code, log, timedOut }); });
});

export interface BranchCompile {
  passed: boolean;
  diagnostics: string;
  elapsed_ms: number;
}

// Runs a single rattlec --proved compile of a crate given as source strings
// (src/main.rt, specs/Lib.antt, proofs/Lib.antt). Infrastructure problems
// (timeout, missing compiler, signal kills) throw so the task retry policy can
// handle them; a non-zero proof exit returns passed:false with diagnostics.
export async function compileCrate(files: { src: string; specs: string; proof: string }): Promise<BranchCompile> {
  const root = await mkdtemp(join(tmpdir(), "rattlebranch_"));
  const name = root.slice(root.lastIndexOf("/") + 1);
  const out = join(root, "out");
  const start = Date.now();
  try {
    await Promise.all(["src", "specs", "proofs", "out"].map(path => mkdir(join(root, path))));
    await Promise.all([
      writeFile(join(root, "src/main.rt"), files.src),
      writeFile(join(root, "specs/Lib.antt"), files.specs),
      writeFile(join(root, "proofs/Lib.antt"), files.proof),
    ]);
    const result = await runCompiler(
      ["/usr/local/bin/rattlec", "build", "--proved", "-o", out, join(root, "src/main.rt")],
      root, compileTimeoutMs,
    );
    if (result.timedOut) throw new Error("Rattle exceeded the 30-minute proof deadline");
    if (result.code === null || [8, 33, 34, 36, 37, 137, 143].includes(result.code)) {
      throw new Error(`Compiler infrastructure failure (exit ${result.code ?? "signal"})`);
    }
    if (result.code !== 0) {
      return { passed: false, diagnostics: result.log.slice(-8_000) || `rattlec exited ${result.code}`, elapsed_ms: Date.now() - start };
    }
    return { passed: true, diagnostics: result.log.slice(-8_000), elapsed_ms: Date.now() - start };
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(join(workspace, "hostbuild", name), { recursive: true, force: true });
  }
}
