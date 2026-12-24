import { expect, test } from "bun:test";
import {
  branchCacheKey, branchIdempotencyKey, branchResultSchema, buildProofSource, buildSearchReport, chunk,
  defaultStrategies, pickWinner, resolveStrategies, searchReportKey, strategySchema, winnerProofKey,
  type BranchResult,
} from "../src/lib/proof-search-helpers.js";

test("the default strategy list has 4-6 uniquely named strategies", () => {
  const strategies = defaultStrategies();
  expect(strategies.length).toBeGreaterThanOrEqual(4);
  expect(strategies.length).toBeLessThanOrEqual(6);
  expect(new Set(strategies.map(s => s.name)).size).toBe(strategies.length);
  for (const strategy of strategies) {
    expect(strategySchema.safeParse(strategy).success).toBeTrue();
    expect(strategy.tactic.length).toBeGreaterThan(0);
  }
});

test("resolveStrategies defaults when missing or empty and dedupes by name", () => {
  expect(resolveStrategies(undefined).map(s => s.name)).toEqual(defaultStrategies().map(s => s.name));
  expect(resolveStrategies([]).length).toBe(defaultStrategies().length);
  const custom = [
    { name: "a", prompt_hint: "", tactic: "tactic a" },
    { name: "a", prompt_hint: "", tactic: "duplicate tactic" },
    { name: "b", prompt_hint: "", tactic: "tactic b" },
  ];
  const resolved = resolveStrategies(custom);
  expect(resolved.map(s => s.name)).toEqual(["a", "b"]);
  expect(resolved[0]!.tactic).toBe("tactic a"); // first occurrence wins
});

test("idempotency and storage keys are stable per run and strategy", () => {
  expect(branchIdempotencyKey("run_123", "default_tactic")).toBe("proof-branch:run_123:default_tactic");
  expect(branchIdempotencyKey("run_123", "default_tactic")).toBe(branchIdempotencyKey("run_123", "default_tactic"));
  expect(branchIdempotencyKey("run_123", "a")).not.toBe(branchIdempotencyKey("run_123", "b"));
  expect(branchCacheKey("run_123", "grind_qf-first")).toBe(
    "runs/run_123/proof-search/branches/grind_qf-first.json",
  );
  expect(searchReportKey("run_123")).toBe("runs/run_123/proof-search.json");
  expect(winnerProofKey("run_123")).toBe("runs/run_123/proof-search/winner.proof.antt");
});

test("chunk splits strategies into waves bounded by max_parallel", () => {
  expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  expect(chunk([1, 2], 4)).toEqual([[1, 2]]);
  expect(chunk([], 3)).toEqual([]);
  expect(() => chunk([1], 0)).toThrow();
});

const strategy = (name: string) => ({ name, prompt_hint: "", tactic: `${name} tactic` });
const outcome = (index: number, name: string, passed: boolean, elapsed_ms: number): BranchResult & { index: number } => ({
  index, strategy: strategy(name), passed, diagnostics: "", elapsed_ms,
});

test("pickWinner returns undefined when nothing passed", () => {
  expect(pickWinner([])).toBeUndefined();
  expect(pickWinner([outcome(0, "a", false, 10), outcome(1, "b", false, 5)])).toBeUndefined();
});

test("pickWinner is first-passed-wins by elapsed time with index tie-break", () => {
  // Earliest finisher wins even if listed later in the array.
  expect(pickWinner([
    outcome(0, "slow", true, 900),
    outcome(1, "fast", true, 100),
  ])!.strategy.name).toBe("fast");
  // Deterministic tie-break on equal elapsed_ms: lowest strategy index.
  const tied = [outcome(1, "second", true, 50), outcome(0, "first", true, 50)];
  expect(pickWinner(tied)!.strategy.name).toBe("first");
  expect(pickWinner([...tied].reverse())!.strategy.name).toBe("first");
  // Failures never win even with lower elapsed_ms.
  expect(pickWinner([
    outcome(0, "failed-fast", false, 1),
    outcome(1, "passed-slow", true, 999),
  ])!.strategy.name).toBe("passed-slow");
});

test("buildProofSource splices the tactic into the proofs template", () => {
  const proof = buildProofSource(strategy("hole-driven"));
  expect(proof).toContain("from RattleGenerated.Prelude use ThisTarget");
  expect(proof).toContain("mod proofs");
  expect(proof).toContain("hole-driven tactic");
  expect(proof.endsWith("\n")).toBeTrue();
});

test("buildSearchReport records every strategy and embeds the winning proof", () => {
  const outcomes = [
    { ...outcome(0, "a", false, 10), diagnostics: "hole ?h1 remains" },
    { ...outcome(1, "b", true, 20), proof_source: "proof text b" },
  ];
  const report = buildSearchReport({
    runId: "run_1", crate: "fixture", fn_name: "midpoint", spec_source: "spec",
    elapsed_ms: 25, outcomes, winner: pickWinner(outcomes),
  });
  expect(report.strategies.map(s => [s.strategy, s.passed])).toEqual([["a", false], ["b", true]]);
  expect(report.winner).toMatchObject({ strategy: "b", index: 1, proof_source: "proof text b" });
  const noWin = buildSearchReport({
    runId: "run_1", crate: "fixture", fn_name: "midpoint", spec_source: "spec",
    elapsed_ms: 25, outcomes, winner: undefined,
  });
  expect(noWin.winner).toBeNull();
});

test("branch results round-trip through the cache schema", () => {
  const result = { strategy: strategy("a"), passed: true, diagnostics: "", proof_source: "p", elapsed_ms: 3 };
  expect(branchResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
  expect(branchResultSchema.safeParse({ ...result, passed: "yes" }).success).toBeFalse();
});
