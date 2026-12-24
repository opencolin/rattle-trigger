/**
 * Human spec-gate payload shaping + signed proof receipts.
 *
 * - enrichReviewPacket(): builds the fields a reviewer must see before
 *   approving (spec/candidate diffs, contract source, axiom list, open `?`
 *   goal holes, ELF digest).
 * - buildProofReceipt(): immutable JSON receipt recording the gate decision;
 *   signed with HMAC-SHA256 when RATTLE_RECEIPT_SIGNING_KEY is set.
 * - unifiedDiff(): dependency-free unified-diff formatter (LCS-based).
 */
import { createHmac } from "node:crypto";
import { filesFor, fixture, type Candidate, type Proof } from "../model.js";

// ---------------------------------------------------------------------------
// Unified diff (dependency-free, LCS-based)
// ---------------------------------------------------------------------------

interface DiffOp { tag: " " | "-" | "+"; text: string }

export function unifiedDiff(
  oldText: string, newText: string,
  oldName = "a", newName = "b", context = 3,
): string {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from(
    { length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ tag: " ", text: a[i]! }); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { ops.push({ tag: "-", text: a[i]! }); i++; }
    else { ops.push({ tag: "+", text: b[j]! }); j++; }
  }
  while (i < n) ops.push({ tag: "-", text: a[i++]! });
  while (j < m) ops.push({ tag: "+", text: b[j++]! });

  const changedIdx = ops.flatMap((op, k) => (op.tag !== " " ? [k] : []));
  if (!changedIdx.length) return "";

  const hunks: Array<[number, number]> = [];
  let s = Math.max(0, changedIdx[0]! - context);
  let e = Math.min(ops.length, changedIdx[0]! + context + 1);
  for (let k = 1; k < changedIdx.length; k++) {
    const start = changedIdx[k]! - context;
    const end = changedIdx[k]! + context + 1;
    if (start <= e) e = Math.min(ops.length, end);
    else { hunks.push([s, e]); s = Math.max(0, start); e = Math.min(ops.length, end); }
  }
  hunks.push([s, e]);

  const out: string[] = [`--- ${oldName}`, `+++ ${newName}`];
  const counts = ops.map(op => ({
    a: op.tag !== "+" ? 1 : 0,
    b: op.tag !== "-" ? 1 : 0,
  }));
  for (const [hs, he] of hunks) {
    let aStart = 0, bStart = 0;
    for (let k = 0; k < hs; k++) { aStart += counts[k]!.a; bStart += counts[k]!.b; }
    let aCount = 0, bCount = 0;
    for (let k = hs; k < he; k++) { aCount += counts[k]!.a; bCount += counts[k]!.b; }
    out.push(`@@ -${aStart + 1},${aCount} +${bStart + 1},${bCount} @@`);
    for (let k = hs; k < he; k++) out.push(`${ops[k]!.tag}${ops[k]!.text}`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Spec-gate payload shaping
// ---------------------------------------------------------------------------

const FROM_USE_RE = /\bfrom\s+([A-Za-z0-9_.]+)\s+use\s+([^\n]+)/g;
const HOLE_RE = /\?[A-Za-z_][\w']*/g;

/** AnTT `from <module> use <symbols>` imports = the axioms/lemmas in scope. */
export function extractAxiomList(...texts: string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(FROM_USE_RE)) {
      found.add(`${match[1]}: ${match[2]!.trim()}`);
    }
  }
  return [...found];
}

/** AnTT proof holes surface as `?name` goal tokens; empty list = fully closed. */
export function findOpenGoalHoles(...texts: string[]): string[] {
  const holes = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(HOLE_RE)) holes.add(match[0]!);
  }
  return [...holes];
}

export interface ReviewEnrichment {
  spec_diff: string;
  contract_source: string;
  axiom_list: string[];
  open_goal_holes: string[];
  elf_sha256: string;
  candidate_diff: string;
}

function combined(files: ReturnType<typeof filesFor>): string {
  return `== src/main.rt ==\n${files.source}== specs/Lib.antt ==\n${files.spec}== proofs/Lib.antt ==\n${files.proof}`;
}

/** Everything the reviewer signs off on: what changed vs the reference contract. */
export function enrichReviewPacket(
  candidate: Candidate, proof: Proof, reference: Candidate = fixture,
): ReviewEnrichment {
  const files = filesFor(candidate);
  const ref = filesFor(reference);
  return {
    spec_diff: unifiedDiff(ref.spec, files.spec, "reference/specs/Lib.antt", "candidate/specs/Lib.antt"),
    contract_source: files.source,
    axiom_list: extractAxiomList(files.spec, files.proof),
    open_goal_holes: findOpenGoalHoles(files.source, files.spec, files.proof),
    elf_sha256: proof.binarySha256,
    candidate_diff: unifiedDiff(combined(ref), combined(files), "reference", "candidate"),
  };
}

// ---------------------------------------------------------------------------
// Signed proof receipt
// ---------------------------------------------------------------------------

export type ReceiptDecision = "approved" | "rejected";

export interface ProofReceipt {
  elf_sha256: string;
  axiom_list: string[];
  toolchain_image_digest: string;
  trigger_run_id: string;
  timestamp: string;
  decision: ReceiptDecision;
  reviewer_token_id: string | null;
  signature: string | null;
  signature_scheme: string | null;
}

export interface ReceiptInput {
  elf_sha256: string;
  axiom_list: string[];
  toolchain_image_digest: string;
  trigger_run_id: string;
  decision: ReceiptDecision;
  reviewer_token_id?: string | null;
  now?: Date;
}

/** Canonical receipt body (fixed key order, compact separators) for signing. */
export function canonicalReceiptBody(r: Omit<ProofReceipt, "signature" | "signature_scheme">): string {
  return JSON.stringify({
    elf_sha256: r.elf_sha256,
    axiom_list: r.axiom_list,
    toolchain_image_digest: r.toolchain_image_digest,
    trigger_run_id: r.trigger_run_id,
    timestamp: r.timestamp,
    decision: r.decision,
    reviewer_token_id: r.reviewer_token_id,
  });
}

export function buildProofReceipt(
  input: ReceiptInput,
  signingKey = process.env.RATTLE_RECEIPT_SIGNING_KEY,
): ProofReceipt {
  const base = {
    elf_sha256: input.elf_sha256,
    axiom_list: input.axiom_list,
    toolchain_image_digest: input.toolchain_image_digest,
    trigger_run_id: input.trigger_run_id,
    timestamp: (input.now ?? new Date()).toISOString(),
    decision: input.decision,
    reviewer_token_id: input.reviewer_token_id ?? null,
  };
  const signature = signingKey
    ? createHmac("sha256", signingKey).update(canonicalReceiptBody(base)).digest("hex")
    : null;
  return {
    ...base,
    signature,
    signature_scheme: signature ? "hmac-sha256" : null,
  };
}

export function verifyProofReceipt(receipt: ProofReceipt, signingKey: string): boolean {
  if (!receipt.signature) return false;
  const expected = createHmac("sha256", signingKey)
    .update(canonicalReceiptBody(receipt)).digest("hex");
  return receipt.signature === expected;
}

// ---------------------------------------------------------------------------
// Object-key conventions
// ---------------------------------------------------------------------------

export function releaseReceiptKey(runId: string, reviewDigest: string): string {
  return `releases/${runId}/${reviewDigest}/proof-receipt.json`;
}

export function runReceiptKey(runId: string, reviewDigest: string): string {
  return `runs/${runId}/receipts/${reviewDigest}.json`;
}
