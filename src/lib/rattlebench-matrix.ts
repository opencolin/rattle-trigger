import { z } from "zod";
import { challengeIdSchema, modelIdSchema } from "./rattlebench-manifest.js";

/**
 * RattleBench scoring and matrix aggregation (pure logic; tested in
 * test/rattlebench.test.ts).
 *
 * Scoring rules (docs/rattlebench.md):
 *   - A cell passes only when the amd64 toolchain accepted the candidate
 *     under --proved AND the generated proof + compiler log report zero
 *     unexpected axioms.
 *   - Within a challenge, models rank by: passed first, then iterations
 *     ascending, then total tokens ascending, then wall_ms ascending.
 *   - Leaderboard rows rank models by passes descending, then summed
 *     iterations on passing cells, then summed tokens, then wall_ms.
 */

export const benchCellSchema = z.strictObject({
  challenge_id: challengeIdSchema,
  model_id: modelIdSchema,
  passed: z.boolean(),
  iterations: z.number().int().nonnegative(),
  wall_ms: z.number().nonnegative(),
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  axiom_count: z.number().int().nonnegative(),
  elf_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  diagnostic: z.string().max(8_000).optional(),
  error: z.string().max(2_000).optional(),
});

export type BenchCell = z.infer<typeof benchCellSchema>;

/** Per (model, challenge) child-run dedup key, exactly `bench:<model>:<challenge>`. */
export function benchIdempotencyKey(modelId: string, challengeId: string) {
  return `bench:${modelIdSchema.parse(modelId)}:${challengeIdSchema.parse(challengeId)}`;
}

/**
 * Count `axiom` declarations in generated proof text plus axiom mentions in
 * the compiler log. The Rattle/AnTT accept path emits no axioms; any
 * `axiom` keyword means the model introduced an unverified assumption.
 */
export function countUnexpectedAxioms(proofText: string, log: string) {
  const count = (text: string) => (text.match(/\baxiom\b/gi) ?? []).length;
  return count(proofText) + count(log);
}

function cellTokens(cell: BenchCell) {
  if (cell.input_tokens === undefined && cell.output_tokens === undefined) return undefined;
  return (cell.input_tokens ?? 0) + (cell.output_tokens ?? 0);
}

/** Per-challenge ordering: pass > fail, then iterations, tokens, wall_ms. */
export function compareBenchCells(a: BenchCell, b: BenchCell) {
  if (a.passed !== b.passed) return a.passed ? -1 : 1;
  if (a.iterations !== b.iterations) return a.iterations - b.iterations;
  const tokensA = cellTokens(a) ?? Number.MAX_SAFE_INTEGER;
  const tokensB = cellTokens(b) ?? Number.MAX_SAFE_INTEGER;
  if (tokensA !== tokensB) return tokensA - tokensB;
  if (a.wall_ms !== b.wall_ms) return a.wall_ms - b.wall_ms;
  return a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0;
}

export interface LeaderboardRow {
  model_id: string;
  passes: number;
  total: number;
  pass_rate: number;
  iterations: number;
  input_tokens?: number;
  output_tokens?: number;
  wall_ms: number;
  rank: number;
}

export function leaderboardRows(cells: BenchCell[]): LeaderboardRow[] {
  const byModel = new Map<string, BenchCell[]>();
  for (const cell of cells) {
    const list = byModel.get(cell.model_id) ?? [];
    list.push(cell);
    byModel.set(cell.model_id, list);
  }
  const rows: Omit<LeaderboardRow, "rank">[] = [...byModel.entries()].map(([model_id, list]) => {
    const passes = list.filter(cell => cell.passed).length;
    const passing = list.filter(cell => cell.passed);
    const sum = (pick: (cell: BenchCell) => number | undefined) =>
      passing.reduce((acc, cell) => acc + (pick(cell) ?? 0), 0);
    const anyTokens = passing.some(cell => cell.input_tokens !== undefined || cell.output_tokens !== undefined);
    return {
      model_id,
      passes,
      total: list.length,
      pass_rate: list.length ? passes / list.length : 0,
      iterations: passing.reduce((acc, cell) => acc + cell.iterations, 0),
      input_tokens: anyTokens ? sum(cell => cell.input_tokens) : undefined,
      output_tokens: anyTokens ? sum(cell => cell.output_tokens) : undefined,
      wall_ms: passing.reduce((acc, cell) => acc + cell.wall_ms, 0),
    };
  });
  rows.sort((a, b) => {
    if (a.passes !== b.passes) return b.passes - a.passes;
    if (a.iterations !== b.iterations) return a.iterations - b.iterations;
    const tokensA = (a.input_tokens ?? 0) + (a.output_tokens ?? 0);
    const tokensB = (b.input_tokens ?? 0) + (b.output_tokens ?? 0);
    if (tokensA !== tokensB) return tokensA - tokensB;
    if (a.wall_ms !== b.wall_ms) return a.wall_ms - b.wall_ms;
    return a.model_id < b.model_id ? -1 : 1;
  });
  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}

export interface BenchMatrix {
  version: 1;
  run_id: string;
  generated_at: string;
  models: string[];
  challenges: string[];
  cells: BenchCell[];
  leaderboard: LeaderboardRow[];
  per_challenge_winners: Record<string, string | null>;
}

/** Aggregate finished child cells into the leaderboard/matrix document. */
export function buildMatrix(input: {
  runId: string;
  generatedAt: string;
  models: string[];
  challengeIds: string[];
  cells: BenchCell[];
}): BenchMatrix {
  const winners: Record<string, string | null> = {};
  for (const challengeId of input.challengeIds) {
    const ranked = input.cells
      .filter(cell => cell.challenge_id === challengeId)
      .sort(compareBenchCells);
    const best = ranked[0];
    winners[challengeId] = best && best.passed ? best.model_id : null;
  }
  return {
    version: 1,
    run_id: input.runId,
    generated_at: input.generatedAt,
    models: input.models,
    challenges: input.challengeIds,
    cells: input.cells,
    leaderboard: leaderboardRows(input.cells),
    per_challenge_winners: winners,
  };
}
