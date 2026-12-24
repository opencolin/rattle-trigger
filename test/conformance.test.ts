import { expect, test } from "bun:test";
import { generateProgram, mulberry32 } from "../src/lib/rattle-smith-gen.js";
import { divergenceKind, minimizeProgram, type TargetOutcome } from "../src/lib/minimize.js";

test("mulberry32 is a deterministic [0,1) PRNG", () => {
  const a = mulberry32(7);
  const b = mulberry32(7);
  for (let i = 0; i < 20; i++) {
    const value = a();
    expect(value).toBe(b());
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThan(1);
  }
});

test("seed -> program generation is deterministic and plausible", () => {
  const first = generateProgram(424242);
  expect(generateProgram(424242)).toBe(first);
  expect(generateProgram(424243)).not.toBe(first);
  expect(generateProgram(0)).not.toBe(first);
  expect(first).toContain("// rattle-smith style generated program, seed 424242");
  expect(first).toMatch(/fn fuzz0\(/);
  expect(first).toMatch(/fn main\(\) -> u8/);
  // A corpus of consecutive seeds is stable and mutually distinct.
  const corpus = Array.from({ length: 25 }, (_, i) => generateProgram(20_261_000 + i));
  expect(new Set(corpus).size).toBe(25);
});

const outcome = (overrides: Partial<TargetOutcome>): TargetOutcome => ({
  compiled: true,
  crashed: false,
  exit_code: 0,
  stdout: "ok",
  proof_verdict: "proved",
  diagnostic: "",
  ...overrides,
});

const both = (a: Partial<TargetOutcome>, b: Partial<TargetOutcome>) => ({
  "anthropics/rattle": outcome(a),
  "punnerud/rattle": outcome(b),
});

test("divergenceKind only fires on real disagreements", () => {
  expect(divergenceKind({})).toBeUndefined();
  expect(divergenceKind({ "anthropics/rattle": outcome({}) })).toBeUndefined();
  expect(divergenceKind(both({}, {}))).toBeUndefined();
  // Identical compile rejections on both sides are agreement, not divergence.
  expect(divergenceKind(both(
    { compiled: false, exit_code: null, proof_verdict: "none" },
    { compiled: false, exit_code: null, proof_verdict: "none" },
  ))).toBeUndefined();
});

test("divergenceKind classifies crash, compile, proof, and behavior diffs", () => {
  expect(divergenceKind(both({}, { crashed: true }))).toBe("crash");
  expect(divergenceKind(both({ compiled: false, exit_code: null, proof_verdict: "none" }, {})))
    .toBe("compile-divergence");
  expect(divergenceKind(both(
    { compiled: false, exit_code: null, proof_verdict: "rejected" },
    { compiled: false, exit_code: null, proof_verdict: "none" },
  ))).toBe("proof-divergence");
  expect(divergenceKind(both({}, { exit_code: 1 }))).toBe("behavior-divergence");
  expect(divergenceKind(both({}, { stdout: "different" }))).toBe("behavior-divergence");
});

test("minimizeProgram shrinks while the mock checker still reproduces", async () => {
  const marker = "trigger-bug";
  const source = [
    "// rattle-smith generated",
    "fn padding1() -> u8 { 1 }",
    "fn padding2() -> u8 { 2 }",
    "fn padding3() -> u8 { 3 }",
    `fn main() -> u8 { ${marker}(4) }`,
    "fn padding4() -> u8 { 5 }",
    "",
  ].join("\n");
  const checks: string[] = [];
  const minimized = await minimizeProgram(source, async candidate => {
    checks.push(candidate);
    return candidate.includes(marker);
  });
  expect(minimized).toContain(marker);
  expect(minimized.split("\n").length).toBeLessThan(source.split("\n").length);
  // The result must still reproduce under the same checker.
  expect(minimized.includes(marker)).toBeTrue();
  expect(checks.length).toBeGreaterThan(0);
  // Minimization is idempotent on an already-minimal reproducer.
  const again = await minimizeProgram(minimized, async c => c.includes(marker));
  expect(again).toBe(minimized);
});

test("minimizeProgram returns the input when nothing can be removed", async () => {
  const source = "line1\nline2\nline3\n";
  const minimized = await minimizeProgram(source, async () => false);
  expect(minimized).toBe(source);
});

test("minimizeProgram respects minLines and preserves trailing newline", async () => {
  const source = "a\nb\nc\nd\ne\nf\n";
  const minimized = await minimizeProgram(source, async c => c.includes("f"), { minLines: 3 });
  expect(minimized.endsWith("\n")).toBeTrue();
  expect(minimized.split("\n").filter(l => l.length > 0).length).toBeGreaterThanOrEqual(3);
  expect(minimized).toContain("f");
});
