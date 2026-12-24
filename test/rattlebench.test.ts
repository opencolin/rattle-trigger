import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listChallenges, loadChallenge, parseSignature,
} from "../src/lib/rattlebench-manifest.js";
import {
  benchCellSchema, benchIdempotencyKey, buildMatrix, compareBenchCells,
  countUnexpectedAxioms, leaderboardRows, type BenchCell,
} from "../src/lib/rattlebench-matrix.js";

const signature = `#[total]
fn midpoint(a: u8, b: u8) -> u8
    requires { a ≤ b }
    ensures { specs.Accept a b result }
`;

test("parseSignature extracts the contract and rejects bodies", () => {
  expect(parseSignature(signature)).toEqual({
    name: "midpoint",
    requires: ["a ≤ b"],
    ensures: "specs.Accept a b result",
  });
  expect(() => parseSignature("fn f(a: u8) -> u8 { a }")).toThrow("no ensures");
  expect(() => parseSignature(`${signature}{\n    a + (b - a) / 2\n}\n`)).toThrow("contract only");
});

async function withBenchRoot(challenges: Record<string, { spec?: string; signature?: string; readme?: string }>, fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "rattlebench-manifest-"));
  try {
    for (const [id, files] of Object.entries(challenges)) {
      const dir = join(root, id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "spec.antt"), files.spec ?? "abbrev pub Accept : ℕ → Type 0\nAccept = ℕ\n");
      await writeFile(join(dir, "signature.rt"), files.signature ?? signature);
      await writeFile(join(dir, "README.md"), files.readme ?? "obligation\n");
    }
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("challenge manifests load, hash and list deterministically", async () => {
  await withBenchRoot({
    "b-chal": {},
    "a-chal": {},
    "9_bad id": {},
  }, async root => {
    expect(await listChallenges(root)).toEqual(["a-chal", "b-chal"]);
    const challenge = await loadChallenge(root, "b-chal");
    expect(challenge.contract.name).toBe("midpoint");
    expect(challenge.specSha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(loadChallenge(root, "../escape")).rejects.toThrow();
    await expect(loadChallenge(root, "missing")).rejects.toThrow();
  });
});

test("all shipped benchmark challenges parse as spec-only manifests", async () => {
  const ids = await listChallenges("benchmarks");
  expect(ids).toEqual([
    "abs-diff-u16", "clamp-u8", "midpoint-interval-u8", "percent-floor-ghost", "slice-head-nonempty",
  ]);
  for (const id of ids) {
    const challenge = await loadChallenge("benchmarks", id);
    expect(challenge.contract.name.length).toBeGreaterThan(0);
    expect(challenge.contract.ensures).toContain("specs.Accept");
    expect(challenge.readme.trim().length).toBeGreaterThan(40);
  }
});

test("idempotency keys are bench:<model>:<challenge>", () => {
  expect(benchIdempotencyKey("anthropic/claude-sonnet-5.6", "clamp-u8"))
    .toBe("bench:anthropic/claude-sonnet-5.6:clamp-u8");
  expect(() => benchIdempotencyKey("bad model", "clamp-u8")).toThrow();
});

test("unexpected axioms are counted from proof text and compiler log", () => {
  expect(countUnexpectedAxioms("pub from Auto use auto", "theorem ok")).toBe(0);
  expect(countUnexpectedAxioms("axiom Cheat : Accept", "")).toBe(1);
  expect(countUnexpectedAxioms("", "warning: axiom Cheat admitted")).toBe(1);
  expect(countUnexpectedAxioms("axiom A\naxiom B", "axiom C")).toBe(3);
});

const cell = (over: Partial<BenchCell>): BenchCell => ({
  challenge_id: "clamp-u8",
  model_id: "m",
  passed: false,
  iterations: 1,
  wall_ms: 100,
  axiom_count: 0,
  ...over,
});

test("per-challenge scoring: pass first, then iterations, tokens, wall", () => {
  const slow = cell({ model_id: "slow", passed: true, iterations: 3, input_tokens: 100 });
  const cheap = cell({ model_id: "cheap", passed: true, iterations: 1, input_tokens: 10, output_tokens: 5 });
  const pricey = cell({ model_id: "pricey", passed: true, iterations: 1, input_tokens: 500 });
  const noUsage = cell({ model_id: "unknown-usage", passed: true, iterations: 1 });
  const failed = cell({ model_id: "failed", passed: false, iterations: 4, wall_ms: 1 });
  const ranked = [failed, pricey, noUsage, slow, cheap].sort(compareBenchCells);
  expect(ranked.map(c => c.model_id)).toEqual(["cheap", "pricey", "unknown-usage", "slow", "failed"]);
});

test("leaderboard rows rank passes then iterations then tokens", () => {
  const rows = leaderboardRows([
    cell({ model_id: "a", passed: true, iterations: 2, input_tokens: 10, challenge_id: "c1" }),
    cell({ model_id: "a", passed: true, iterations: 1, output_tokens: 5, challenge_id: "c2" }),
    cell({ model_id: "b", passed: true, iterations: 1, input_tokens: 9000, challenge_id: "c1" }),
    cell({ model_id: "b", passed: false, challenge_id: "c2" }),
    cell({ model_id: "c", challenge_id: "c1" }),
  ]);
  expect(rows.map(row => [row.model_id, row.rank])).toEqual([["a", 1], ["b", 2], ["c", 3]]);
  const a = rows[0]!;
  expect(a.passes).toBe(2);
  expect(a.total).toBe(2);
  expect(a.iterations).toBe(3);
  expect(a.input_tokens).toBe(10);
  expect(a.output_tokens).toBe(5);
  const b = rows[1]!;
  expect(b.passes).toBe(1);
  expect(b.iterations).toBe(1);
});

test("buildMatrix records per-challenge winners and tolerates error cells", () => {
  const matrix = buildMatrix({
    runId: "run_x",
    generatedAt: "2026-01-01T00:00:00.000Z",
    models: ["a", "b"],
    challengeIds: ["c1", "c2"],
    cells: [
      cell({ model_id: "a", passed: true, iterations: 1, challenge_id: "c1", elf_sha256: "a".repeat(64) }),
      cell({ model_id: "b", passed: true, iterations: 2, challenge_id: "c1" }),
      cell({ model_id: "a", challenge_id: "c2" }),
      cell({ model_id: "b", challenge_id: "c2", error: "task crashed" }),
    ],
  });
  expect(matrix.version).toBe(1);
  expect(matrix.per_challenge_winners).toEqual({ c1: "a", c2: null });
  expect(matrix.leaderboard[0]!.model_id).toBe("a");
  expect(() => benchCellSchema.parse(matrix.cells[0])).not.toThrow();
});
