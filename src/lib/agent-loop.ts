/**
 * Reusable durable generate -> verify -> revise loop.
 *
 * Extracted from the verify-rattle pipeline so any task can run a bounded
 * "agent proposes, verifier checks, diagnostics feed the next proposal"
 * cycle with per-attempt S3 checkpoints. The loop is pure orchestration:
 * candidate parsing, identity, seeding and verification all come in as ports,
 * so it works for any Candidate-shaped input and any ProofResult-producing
 * verifier.
 */
import { writeJson, type Storage } from "../storage.js";

export interface AttemptFeedback<C> {
  candidate: C;
  diagnostic: string;
}

export interface AgentLoopPorts<C, V> {
  storage: Storage;
  /** Propose the next candidate; receives the last failed candidate + diagnostic. */
  generate(previous?: AttemptFeedback<C>): Promise<C>;
  /** Run the verifier; must return a status-tagged union with "failed" carrying a diagnostic. */
  verify(candidate: C, id: string): Promise<V>;
  progress(phase: string, detail?: number): void;
}

export interface AgentLoopOptions<C, V> {
  runId: string;
  maxAttempts: number;
  /** Stable digest of a candidate; used for dedupe and S2 checkpoint naming. */
  candidateId(c: C): string;
  /** Validate/parse a candidate restored from checkpoint or produced by generate. */
  parse(raw: unknown): C;
  /** Deterministic seed candidate (fixture mode); skips `generate` on attempt 1. */
  seed?: C;
  /** Stop the loop on the first verification failure instead of revising. */
  stopOnFailure?: boolean;
  /** Type guard: does a verify() result mean "proved"? */
  isVerified(result: V): boolean;
  /** Extract the diagnostic string from a failed verify() result. */
  diagnosticOf(result: V): string;
}

export type AgentLoopResult<C, V> =
  | { status: "verified"; candidate: C; candidateId: string; result: V; attempt: number }
  | { status: "failed"; reason: "unchanged-candidate" | "no-passing-candidate"; diagnostic?: string };

export async function runAgentLoop<C, V>(
  opts: AgentLoopOptions<C, V>,
  ports: AgentLoopPorts<C, V>,
): Promise<AgentLoopResult<C, V>> {
  const { storage } = ports;
  let previous: AttemptFeedback<C> | undefined;
  const seen = new Set<string>();

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    ports.progress("generating", attempt);
    const checkpoint = `runs/${opts.runId}/candidates/${attempt}.json`;
    const saved = await storage.read(checkpoint);
    const raw = saved !== undefined
      ? JSON.parse(saved.toString("utf8"))
      : (opts.seed !== undefined ? opts.seed : await ports.generate(previous));
    const candidate = opts.parse(raw);
    if (!saved) await writeJson(storage, checkpoint, candidate);

    const id = opts.candidateId(candidate);
    if (seen.has(id)) {
      return { status: "failed", reason: "unchanged-candidate" };
    }
    seen.add(id);

    ports.progress("proving", attempt);
    const result = await ports.verify(candidate, id);
    if (!opts.isVerified(result)) {
      const diagnostic = opts.diagnosticOf(result);
      previous = { candidate, diagnostic };
      if (opts.stopOnFailure) break;
      continue;
    }
    return { status: "verified", candidate, candidateId: id, result, attempt };
  }
  return {
    status: "failed",
    reason: "no-passing-candidate",
    diagnostic: previous?.diagnostic,
  };
}
