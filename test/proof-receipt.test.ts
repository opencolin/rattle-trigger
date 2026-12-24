import { expect, test } from "bun:test";
import {
  buildProofReceipt, canonicalReceiptBody, enrichReviewPacket, extractAxiomList,
  findOpenGoalHoles, releaseReceiptKey, runReceiptKey, unifiedDiff, verifyProofReceipt,
} from "../src/lib/proof-receipt.js";
import { filesFor, fixture, sha256 } from "../src/model.js";
import { image } from "../src/toolchain.js";

const proof = {
  binarySha256: "a".repeat(64),
  sourceSha256: "b".repeat(64),
  specSha256: "c".repeat(64),
  proofSha256: "d".repeat(64),
  theoremSha256: "e".repeat(64),
  verdictSha256: "a".repeat(64),
  elapsedMs: 10,
};

test("unifiedDiff produces hunks for changed lines and nothing for identical input", () => {
  expect(unifiedDiff("x\ny\nz\n", "x\ny\nz\n")).toBe("");
  const diff = unifiedDiff("a\nb\nc\nd\ne\nf\ng\n", "a\nb\nc\nD\ne\nf\ng\n", "old", "new");
  expect(diff).toContain("--- old");
  expect(diff).toContain("+++ new");
  expect(diff).toContain("@@ -1,7 +1,7 @@");
  expect(diff).toContain("-d");
  expect(diff).toContain("+D");
});

test("unifiedDiff splits distant changes into separate hunks", () => {
  const old = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9", "l10", "l11", "l12"].join("\n");
  const modified = old.replace("l1", "L1").replace("l11", "L11");
  const hunks = unifiedDiff(old, modified).match(/@@/g)!.length / 2;
  expect(hunks).toBe(2);
});

test("extractAxiomList collects AnTT from/use imports", () => {
  const axioms = extractAxiomList(
    "from Prim.Native.Nat use ℕ, ◌≤◌, ◌+◌\nabbrev pub Accept : ℕ → ℕ → ℕ → Type 0",
    "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic\n",
  );
  expect(axioms).toContain("Prim.Native.Nat: ℕ, ◌≤◌, ◌+◌");
  expect(axioms).toContain("Rattle.core.specs.Lemmas.Auto: auto as default_tactic");
});

test("findOpenGoalHoles finds ?-style goal tokens", () => {
  expect(findOpenGoalHoles("trivial proof, no holes")).toEqual([]);
  expect(findOpenGoalHoles("goal ?hole1 remains, also ?hole2")).toEqual(["?hole1", "?hole2"]);
});

test("enrichReviewPacket exposes spec diff, contract source, axioms and ELF hash", () => {
  const candidate = { ...fixture, predicate: "(a ≤ m) × (m ≤ b) × (m ≤ a + b)" };
  const enr = enrichReviewPacket(candidate, proof);
  expect(enr.elf_sha256).toBe(proof.binarySha256);
  expect(enr.contract_source).toContain("ensures { specs.Accept a b result }");
  expect(enr.spec_diff).toContain("-Accept a b m = (a ≤ m) × (m ≤ b)");
  expect(enr.spec_diff).toContain("+Accept a b m = (a ≤ m) × (m ≤ b) × (m ≤ a + b)");
  expect(enr.axiom_list.length).toBeGreaterThan(0);
  expect(enr.open_goal_holes).toEqual([]);
  expect(enr.candidate_diff).toContain("== proofs/Lib.antt ==");
  expect(enr.candidate_diff).toContain("-Accept a b m = (a ≤ m) × (m ≤ b)");
});

test("enrichReviewPacket for the fixture itself is an empty diff", () => {
  const enr = enrichReviewPacket(fixture, proof);
  expect(enr.spec_diff).toBe("");
  expect(enr.candidate_diff).toBe("");
});

test("buildProofReceipt signs with HMAC and verifyProofReceipt checks it", () => {
  const receipt = buildProofReceipt({
    elf_sha256: sha256("elf-bytes"),
    axiom_list: ["Prim.Native.Nat: ℕ"],
    toolchain_image_digest: image,
    trigger_run_id: "run_1",
    decision: "approved",
    reviewer_token_id: "tok_1",
    now: new Date("2026-01-01T00:00:00Z"),
  }, "test-key");
  expect(receipt.signature).toBeTruthy();
  expect(receipt.signature_scheme).toBe("hmac-sha256");
  expect(receipt.timestamp).toBe("2026-01-01T00:00:00.000Z");
  expect(verifyProofReceipt(receipt, "test-key")).toBeTrue();
  expect(verifyProofReceipt(receipt, "wrong-key")).toBeFalse();
  expect(verifyProofReceipt({ ...receipt, decision: "rejected" }, "test-key")).toBeFalse();
});

test("unsigned receipts carry signature=null and canonical body is stable", () => {
  const receipt = buildProofReceipt({
    elf_sha256: "a".repeat(64),
    axiom_list: [],
    toolchain_image_digest: image,
    trigger_run_id: "run_1",
    decision: "rejected",
    now: new Date("2026-01-01T00:00:00Z"),
  }, "");
  expect(receipt.signature).toBeNull();
  expect(receipt.reviewer_token_id).toBeNull();
  expect(canonicalReceiptBody(receipt)).toBe(canonicalReceiptBody({ ...receipt }));
});

test("receipt key helpers keep runs/ and releases/ prefixes separate", () => {
  const digest = "f".repeat(64);
  expect(releaseReceiptKey("run_1", digest)).toBe(`releases/run_1/${digest}/proof-receipt.json`);
  expect(runReceiptKey("run_1", digest)).toBe(`runs/run_1/receipts/${digest}.json`);
});
