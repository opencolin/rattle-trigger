/**
 * Pure logic for the conformance-nightly differential fuzzer: per-target
 * outcome comparison (divergence detection) and line-based delta minimization
 * of reproducer programs. No I/O — the compile/run probes that produce
 * `TargetOutcome`s live in src/trigger/conformance-nightly.ts.
 */

/** Behavior of one compiler target on one generated program. */
export interface TargetOutcome {
  /** The compiler produced an executable without crashing/timing out. */
  compiled: boolean;
  /** The compiler or the produced binary died by signal/timeout/crash code. */
  crashed: boolean;
  /** Exit code of the produced binary; null when it never ran. */
  exit_code: number | null;
  /** Captured program stdout (truncated). */
  stdout: string;
  /**
   * Verdict of the `--proved` build: "proved" when the build succeeded,
   * "rejected" when the failure looked like a contract/proof rejection,
   * "none" otherwise (syntax/type errors, crashes, timeouts).
   */
  proof_verdict: "proved" | "rejected" | "none";
  /** Tail of the compiler or program diagnostic, for issue reports. */
  diagnostic: string;
}

export type DivergenceKind =
  /** At least one target crashed or hung: always worth an issue. */
  | "crash"
  /** Targets disagree on whether the program compiles at all. */
  | "compile-divergence"
  /** Both reject/accept compilation, but proof verdicts differ. */
  | "proof-divergence"
  /** Both compile and run, but exit code or stdout differ. */
  | "behavior-divergence";

/**
 * Compare per-target outcomes and classify the divergence, or return
 * undefined when the targets agree. Requires at least two targets; a single
 * outcome can never diverge.
 */
export function divergenceKind(targets: Record<string, TargetOutcome>): DivergenceKind | undefined {
  const outcomes = Object.values(targets);
  if (outcomes.length < 2) return undefined;
  if (outcomes.some(outcome => outcome.crashed)) return "crash";
  if (new Set(outcomes.map(outcome => outcome.compiled)).size > 1) return "compile-divergence";
  if (!outcomes[0]!.compiled) {
    // All targets rejected the program: differing proof verdicts are the only
    // interesting signal (e.g. one rejects on contract grounds, the other on
    // syntax). Identical rejections are agreement.
    return new Set(outcomes.map(outcome => outcome.proof_verdict)).size > 1
      ? "proof-divergence"
      : undefined;
  }
  if (new Set(outcomes.map(outcome => outcome.proof_verdict)).size > 1) return "proof-divergence";
  if (new Set(outcomes.map(outcome => outcome.exit_code)).size > 1) return "behavior-divergence";
  if (new Set(outcomes.map(outcome => outcome.stdout)).size > 1) return "behavior-divergence";
  return undefined;
}

/**
 * Line-based delta minimization: greedily delete the largest line spans that
 * keep `reproduces(candidate)` true, halving the deletion chunk whenever no
 * span at the current granularity can be removed. `reproduces` is async
 * because checking a candidate means recompiling/rerunning it on each target.
 *
 * The result always still reproduces (the minimizer returns the input
 * unchanged if nothing can be removed) and never drops below `minLines`
 * lines. A trailing newline is preserved when the input had one.
 */
export async function minimizeProgram(
  source: string,
  reproduces: (candidate: string) => Promise<boolean>,
  { minLines = 2 }: { minLines?: number } = {},
): Promise<string> {
  const trailingNewline = source.endsWith("\n");
  let lines = source.split("\n");
  if (trailingNewline) lines.pop(); // split leaves a final "" we should not count
  const render = (ls: string[]) => ls.join("\n") + (trailingNewline ? "\n" : "");

  let chunk = Math.max(1, Math.floor(lines.length / 2));
  while (lines.length > minLines) {
    let removed = false;
    for (let start = 0; start < lines.length && lines.length - 1 >= minLines;) {
      const end = Math.min(start + chunk, lines.length);
      const candidate = [...lines.slice(0, start), ...lines.slice(end)];
      if (candidate.length >= minLines && (await reproduces(render(candidate)))) {
        lines = candidate;
        removed = true;
        // Retry at the same offset: indices after the deleted span shifted.
      } else {
        start = end;
      }
    }
    if (!removed) {
      if (chunk === 1) break;
      chunk = Math.max(1, Math.floor(chunk / 2));
    }
  }
  return render(lines);
}
