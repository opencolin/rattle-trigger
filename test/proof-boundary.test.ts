import { expect, test } from "bun:test";
import {
  apiBaseUrl, buildPatchPayload, buildReceipt, classifyBoundary, detectCrateDir, dirOf,
  needsReverification, parseAxioms, parseProjects, recheckIdempotencyKey, receiptKey,
  reverificationMaxAgeMs,
} from "../src/lib/proof-boundary-core.js";
import { githubAuthEnv, sanitizeRepoUrl } from "../src/lib/proof-boundary-run.js";

test("classifies Verified to x86 only when proofs check and the ELF matches the verdict", () => {
  const full = { proofsPresent: true, proofsChecked: true, elfProduced: true, verdictMatches: true };
  expect(classifyBoundary(full)).toBe("Verified to x86");
  // ELF produced but not byte-identical to the checked verdict is not ELF-level verification.
  expect(classifyBoundary({ ...full, verdictMatches: false })).toBe("AnTT Kernel Checked");
  expect(classifyBoundary({ ...full, elfProduced: false })).toBe("AnTT Kernel Checked");
  expect(classifyBoundary({ ...full, elfProduced: false, verdictMatches: false })).toBe("AnTT Kernel Checked");
});

test("classifies Unproved when proofs were not kernel-checked", () => {
  expect(classifyBoundary({
    proofsPresent: false, proofsChecked: false, elfProduced: false, verdictMatches: false,
  })).toBe("Unproved");
  // Prover rejected the build — stronger evidence of "not proved" than missing files.
  expect(classifyBoundary({
    proofsPresent: true, proofsChecked: false, elfProduced: false, verdictMatches: false,
  })).toBe("Unproved");
});

test("parses axiom lists from BUILD.bazel across attributes and dedupes", () => {
  const build = `
rattle_library(
    name = "core",
    axioms = [
        "Rattle.core.specs.Lemmas.Auto",  # default tactic
        'Prim.Native.Nat',
    ],
    allowed_axioms = ["Rattle.core.specs.Lemmas.Auto"],
)

rattle_binary(
    name = "app",
    trusted_axioms = ["Rattle.Generated.Prelude"],
)
`;
  expect(parseAxioms(build)).toEqual([
    "Prim.Native.Nat",
    "Rattle.Generated.Prelude",
    "Rattle.core.specs.Lemmas.Auto",
  ]);
});

test("parseAxioms ignores non-axiom attributes and empty input", () => {
  expect(parseAxioms(`rattle_library(name = "x", deps = ["//a", '//b'])`)).toEqual([]);
  expect(parseAxioms("")).toEqual([]);
  expect(parseAxioms(`max_axiom_count = 3`)).toEqual([]);
});

test("detectCrateDir honors an explicit crate_path", () => {
  const files = [
    { path: "third_party/lib/BUILD.bazel", contents: "cc_library(name = 'c')" },
    { path: "crates/midpoint/BUILD.bazel", contents: "rattle_library(name = 'midpoint')" },
  ];
  expect(detectCrateDir(files, "crates/midpoint")).toBe("crates/midpoint");
  expect(detectCrateDir(files, "crates/midpoint/")).toBe("crates/midpoint");
  expect(detectCrateDir(files, "crates/midpoint/BUILD.bazel")).toBe("crates/midpoint");
  expect(detectCrateDir(files, "missing/dir")).toBeUndefined();
});

test("detectCrateDir prefers the shallowest Rattle-marked BUILD file", () => {
  const files = [
    { path: "a/b/c/BUILD.bazel", contents: "rattle_binary(name = 'deep')" },
    { path: "sdk/BUILD.bazel", contents: "load(\"//:defs.bzl\", \"cc_library\")" },
    { path: "app/BUILD.bazel", contents: "rattle_entry(name = 'app')" },
  ];
  expect(detectCrateDir(files)).toBe("app");
  // No Rattle markers → shallowest BUILD overall.
  expect(detectCrateDir([files[1]!, { path: "x/y/BUILD", contents: "cc_library()" }])).toBe("sdk");
  expect(detectCrateDir([])).toBeUndefined();
});

test("dirOf handles root-level and nested paths", () => {
  expect(dirOf("BUILD.bazel")).toBe(".");
  expect(dirOf("a/b/BUILD.bazel")).toBe("a/b");
});

test("needsReverification covers missing, stale, fresh, and invalid verified_at", () => {
  const now = new Date("2026-02-01T00:00:00Z");
  const base = { id: "p", repo_url: "https://github.com/a/b" };
  expect(needsReverification({ ...base }, now)).toBeTrue();
  expect(needsReverification({ ...base, verified_at: null }, now)).toBeTrue();
  expect(needsReverification({ ...base, verified_at: "not-a-date" }, now)).toBeTrue();
  const stale = new Date(now.getTime() - reverificationMaxAgeMs - 1_000).toISOString();
  expect(needsReverification({ ...base, verified_at: stale }, now)).toBeTrue();
  const fresh = new Date(now.getTime() - reverificationMaxAgeMs + 60_000).toISOString();
  expect(needsReverification({ ...base, verified_at: fresh }, now)).toBeFalse();
  // No repo to check → never due.
  expect(needsReverification({ id: "p", repo_url: "" }, now)).toBeFalse();
});

test("recheck idempotency keys are stable within a week and distinct across weeks", () => {
  const sunday = new Date("2026-02-01T03:00:00Z"); // weekly cron instant
  const later = new Date("2026-02-04T12:00:00Z");
  const nextWeek = new Date("2026-02-08T03:00:00Z");
  const a = recheckIdempotencyKey(sunday, "proj-1");
  expect(recheckIdempotencyKey(later, "proj-1")).toBe(a);
  expect(recheckIdempotencyKey(nextWeek, "proj-1")).not.toBe(a);
  expect(recheckIdempotencyKey(sunday, "proj-2")).not.toBe(a);
});

test("buildPatchPayload shapes the hub contract including mismatch flags", () => {
  const at = new Date("2026-02-01T03:00:00Z");
  const match = buildPatchPayload({
    claimedBoundary: "Verified to x86", verifiedBoundary: "Verified to x86",
    verifiedAt: at, receiptUrl: "s3://b/receipts/p/run_1.json", axioms: ["A"],
  });
  expect(match).toEqual({
    verified_boundary: "Verified to x86",
    verified_at: "2026-02-01T03:00:00.000Z",
    proof_receipt_url: "s3://b/receipts/p/run_1.json",
    axiom_list: ["A"],
    mismatch: false,
    verification_status: "attested",
  });
  expect(buildPatchPayload({
    claimedBoundary: "Verified to x86", verifiedBoundary: "Unproved",
    verifiedAt: at, receiptUrl: null, axioms: [],
  }).mismatch).toBeTrue();
  // "Proposed / RFC" projects are always a mismatch once attested — the claim
  // was never a measured boundary.
  expect(buildPatchPayload({
    claimedBoundary: "Proposed / RFC", verifiedBoundary: "AnTT Kernel Checked",
    verifiedAt: at, receiptUrl: null, axioms: [],
  }).mismatch).toBeTrue();
});

test("buildPatchPayload flags failed attestations", () => {
  const failed = buildPatchPayload({
    claimedBoundary: "AnTT Kernel Checked", verifiedBoundary: null,
    verifiedAt: new Date("2026-02-01T03:00:00Z"), receiptUrl: "s3://b/r.json",
    axioms: [], error: "git clone exited 128",
  });
  expect(failed).toMatchObject({
    verified_boundary: null,
    verification_status: "failed",
    verification_error: "git clone exited 128",
    mismatch: true,
  });
});

test("buildReceipt embeds the patch plus provenance", () => {
  const patch = buildPatchPayload({
    claimedBoundary: "Verified to x86", verifiedBoundary: "Verified to x86",
    verifiedAt: new Date("2026-02-01T03:00:00Z"), receiptUrl: "s3://b/r.json", axioms: ["A"],
  });
  const receipt = buildReceipt({
    projectId: "p", repoUrl: "https://github.com/a/b", cratePath: "crates/midpoint",
    commit: "a".repeat(40), claimedBoundary: "Verified to x86", patch,
    toolchain: { image: "img@sha256:x", upstreamRevision: "rev" }, runId: "run_1",
  });
  expect(receipt).toMatchObject({
    schema: "rattle.skin/proof-receipt@1",
    project_id: "p",
    verified_boundary: "Verified to x86",
    toolchain: { image: "img@sha256:x", compiler: "rattlec build --proved" },
    trigger_run_id: "run_1",
  });
});

test("receiptKey and apiBaseUrl follow the documented shapes", () => {
  expect(receiptKey("proj", "run_1")).toBe("receipts/proj/run_1.json");
  expect(apiBaseUrl({} as NodeJS.ProcessEnv)).toBe("https://rattle.skin");
  expect(apiBaseUrl({ RATTLE_API_URL: "https://hub.example/" } as NodeJS.ProcessEnv))
    .toBe("https://hub.example");
});

test("parseProjects accepts an array or an envelope and drops malformed rows", () => {
  const row = { id: "p1", repo_url: "https://github.com/a/b", claimed_boundary: "Verified to x86" };
  expect(parseProjects([row])).toHaveLength(1);
  expect(parseProjects({ projects: [row, { id: "bad" }, null] })).toHaveLength(1);
  expect(parseProjects({ items: [row] })).toHaveLength(0);
  expect(parseProjects("nope")).toHaveLength(0);
});

test("githubAuthEnv scopes the basic-auth header to github.com clones only", () => {
  const env = githubAuthEnv("https://github.com/org/private-repo", "tok");
  const expected = `Authorization: basic ${Buffer.from("x-access-token:tok").toString("base64")}`;
  expect(env.GIT_CONFIG_VALUE_0).toBe(expected);
  expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraHeader");
  expect(env.GIT_CONFIG_COUNT).toBe("1");
  expect(githubAuthEnv("https://gitlab.com/org/repo", "tok")).toEqual({});
  expect(githubAuthEnv("git@github.com:org/repo.git", "tok")).toEqual({});
  expect(githubAuthEnv("https://github.com/org/repo", undefined)).toEqual({});
});

test("sanitizeRepoUrl strips embedded credentials", () => {
  expect(sanitizeRepoUrl("https://user:pass@github.com/a/b")).toBe("https://github.com/a/b");
  expect(sanitizeRepoUrl("https://github.com/a/b")).toBe("https://github.com/a/b");
  expect(sanitizeRepoUrl("not a url")).toBe("not a url");
});
