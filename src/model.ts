import { createHash } from "node:crypto";
import { z } from "zod";

export const brief =
  "For any ordered bytes a ≤ b, return a byte in the closed interval [a, b]. Prefer computing the midpoint rounded down.";

export const candidateSchema = z.strictObject({
  expression: z.string().min(1).max(120)
    .regex(/^[ab0-9 +*/%()-]+$/)
    .refine(value => !/\/\/|\/\*|\*\/|--/.test(value)),
  predicate: z.string().min(1).max(160)
    .regex(/^[abm0-9 +≤×()]+$/),
});

export type Candidate = z.infer<typeof candidateSchema>;

export const fixture: Candidate = {
  expression: "a + (b - a) / 2",
  predicate: "(a ≤ m) × (m ≤ b)",
};

export function sha256(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function filesFor(input: Candidate) {
  const { expression, predicate } = candidateSchema.parse(input);
  return {
    source: `#[total]
fn midpoint(a: u8, b: u8) -> u8
    requires { a ≤ b }
    ensures { specs.Accept a b result }
{
    ${expression}
}

fn main() -> u8 {
    midpoint(10, 20)
}
`,
    spec: `from Prim.Native.Nat use ℕ, ◌≤◌, ◌+◌

abbrev pub Accept : ℕ → ℕ → ℕ → Type 0
Accept a b m = ${predicate}
`,
    proof: `from RattleGenerated.Prelude use ThisTarget
mod proofs ⦃this_target : ThisTarget⦄ where

pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic
`,
  };
}

export const runIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const inputSchema = z.strictObject({ mode: z.enum(["agent", "fixture"]).default("agent") });

export const proofSchema = z.strictObject({
  binarySha256: digestSchema,
  sourceSha256: digestSchema,
  specSha256: digestSchema,
  proofSha256: digestSchema,
  theoremSha256: digestSchema,
  verdictSha256: digestSchema,
  elapsedMs: z.number().nonnegative(),
});

export type Proof = z.infer<typeof proofSchema>;
export type ProofResult = { status: "proved"; proof: Proof } | { status: "failed"; diagnostic: string };

export const approvalSchema = z.strictObject({
  decision: z.enum(["approve", "reject"]),
  reviewDigest: digestSchema,
  reviewer: z.string().trim().min(1).max(120),
});

export function candidateId(candidate: Candidate) {
  return sha256(JSON.stringify(filesFor(candidate)));
}
