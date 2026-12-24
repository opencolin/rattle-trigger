import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apiBaseUrl, botInputSchema, buildPatchPayload, buildReceipt, claimConfirmed, classifyBoundary, detectCrateDir, dirOf,
  judge, mayBuild, needsReverification, parseAxioms, parseProjects, parseRepoAddress, recheckIdempotencyKey, receiptKey,
  reverificationMaxAgeMs,
} from "../src/lib/proof-boundary-core.js";
import {
  attestCrate, gitClone, githubAuthEnv, sanitizeRepoUrl, systemRunner, type Runner,
} from "../src/lib/proof-boundary-run.js";

/** Runs the real runner, but asks the child to print its environment instead. */
const printEnv: Runner = (_argv, _cwd, timeoutMs, env) => systemRunner(["/usr/bin/env"], ".", timeoutMs, env);

/** Every key this project can hold, each with a value that is easy to find. */
const keys = [
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "RATTLE_API_KEY",
  "RATTLE_RECEIPT_SIGNING_KEY", "AI_GATEWAY_API_KEY", "TRIGGER_SECRET_KEY", "SOME_FUTURE_KEY",
];

async function withKeys<T>(run: () => Promise<T>): Promise<T> {
  const before = { ...process.env };
  for (const key of keys) process.env[key] = `leaked-${key}`;
  try { return await run(); }
  finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
}

test("the prover never sees the worker's keys", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "badge-bot-"));
  try {
    await mkdir(join(repoRoot, "src"));
    await mkdir(join(repoRoot, "proofs"));
    await writeFile(join(repoRoot, "src/main.rt"), "fn main() -> u8 { 0 }\n");
    await writeFile(join(repoRoot, "proofs/Lib.antt"), "mod proofs\n");
    let seen = "";
    await withKeys(() => attestCrate({
      repoRoot, crateRel: ".", bazelWorkspace: repoRoot,
      async execute(...args) {
        const result = await printEnv(...args);
        seen = result.log;
        return result;
      },
    }));
    expect(seen).toContain("RATTLE_IN_CONTAINER=1");
    expect(seen).toContain("HOME=/home/ubuntu");
    expect(seen).not.toContain("leaked-");
    for (const key of keys) expect(seen).not.toContain(`${key}=`);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("git gets its own token and no other key", async () => {
  const result = await withKeys(() =>
    gitClone("https://github.com/a/b", "unused", { token: "clone-token", execute: printEnv }));
  expect(result.log).toContain("GIT_CONFIG_VALUE_0=Authorization: basic ");
  expect(result.log).not.toContain("leaked-");
});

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
  // Doing better than the claim isn't a mismatch.
  expect(buildPatchPayload({
    claimedBoundary: "Proposed / RFC", verifiedBoundary: "AnTT Kernel Checked",
    verifiedAt: at, receiptUrl: null, axioms: [],
  }).mismatch).toBeFalse();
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

test("accepts what rattle.skin sends: numeric ids and every claim it allows", () => {
  const [project] = parseProjects({
    projects: [{ id: 578, name: "rattle-101", repo_url: "https://github.com/opencolin/rattle-101", claimed_boundary: "AnTT Kernel Checked" }],
  });
  expect(project?.id).toBe("578");
  // One oversized link must not stop the weekly job for everyone else.
  expect(parseProjects([{ id: 1, repo_url: `https://github.com/opencolin/x?${"x".repeat(2000)}` }])).toEqual([]);
  for (const claimed_boundary of ["Verified to x86", "AnTT Kernel Checked", "Spec Check Only", "Unproved / Utility", "Proposed / RFC"]) {
    const input = botInputSchema.parse({ project_id: 578, repo_url: "https://github.com/a/b", claimed_boundary });
    expect(input).toMatchObject({ project_id: "578", claimed_boundary });
  }
});

test("an honest claim isn't a mismatch, and an overclaim is", () => {
  expect(claimConfirmed("Verified to x86", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("AnTT Kernel Checked", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", "Unproved")).toBeTrue();
  expect(claimConfirmed("Spec Check Only", "Unproved")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", null)).toBeFalse();
  expect(claimConfirmed("AnTT Kernel Checked", "Unproved")).toBeFalse();
  expect(claimConfirmed("Verified to x86", "AnTT Kernel Checked")).toBeFalse();
  expect(claimConfirmed("Verified to x86", null)).toBeFalse();
  expect(claimConfirmed(undefined, "Unproved")).toBeFalse();
});

test("proofs that weren't confirmed are never published as Unproved, and the build log stays private", () => {
  const evidence = {
    proofsPresent: true, proofsChecked: false, elfProduced: false, verdictMatches: false, buildLogTail: "private source",
  };
  for (const skippedReason of ["proved-build-failed", "no-rattle-source", undefined]) {
    const { boundary, failure } = judge({ ...evidence, skippedReason });
    expect(boundary).toBeNull();
    expect(failure).toBeString();
    expect(failure).not.toContain("private source");
  }
  expect(judge({ ...evidence, proofsPresent: false, skippedReason: "no-proof-material" })).toEqual({ boundary: "Unproved" });
  expect(judge({ ...evidence, proofsChecked: true, elfProduced: true, verdictMatches: true }))
    .toEqual({ boundary: "Verified to x86" });
});

test("finds the proof of a crate whose name rattlec has to change", async () => {
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  elf.writeUInt16LE(2, 16); elf.writeUInt16LE(62, 18); elf.writeUInt16LE(1, 56);
  for (const [crate, file, program] of [
    ["01_midpoint", "main.rt", "_01_midpoint"], ["my-crate", "main.rt", "my_crate"], ["tools", "greet.v2.rt", "greet_v2"],
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), "badge-bot-"));
    try {
      await mkdir(join(root, crate, "src"), { recursive: true });
      await mkdir(join(root, crate, "proofs"));
      await writeFile(join(root, crate, "src", file), "fn main() -> u8 { 0 }\n");
      await writeFile(join(root, crate, "proofs/Lib.antt"), "mod proofs\n");
      const evidence = await attestCrate({
        repoRoot: root, crateRel: crate, bazelWorkspace: join(root, "workspace"),
        async execute(argv) {
          const built = join(root, "workspace/bazel-bin/hostbuild", program);
          await mkdir(built, { recursive: true });
          await writeFile(join(argv[4]!, program), elf);
          await writeFile(join(built, `${program}.verdict`), elf);
          await writeFile(join(built, `${program}.theorem`), "checked theorem");
          return { code: 0, log: "proved", timedOut: false };
        },
      });
      expect(judge({ ...evidence, proofsChecked: evidence.buildSucceeded && evidence.theoremPresent }))
        .toEqual({ boundary: "Verified to x86" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("reads a repository out of the links people list, and skips the rest", () => {
  expect(parseRepoAddress("https://github.com/opencolin/rattle-101"))
    .toEqual({ cloneUrl: "https://github.com/opencolin/rattle-101", owner: "opencolin" });
  expect(parseRepoAddress("https://github.com/a/b.git/")).toEqual({ cloneUrl: "https://github.com/a/b", owner: "a" });
  expect(parseRepoAddress("https://github.com/anthropics/rattle/tree/main/rattle/examples/zlib")).toEqual({
    cloneUrl: "https://github.com/anthropics/rattle", owner: "anthropics", ref: "main", cratePath: "rattle/examples/zlib",
  });
  for (const link of [
    "https://github.com/anthropics/rattle/issues/214#antt-mcp", "https://github.com/modulovalue",
    "https://github.com/opencolin/x%2F..%2F..%2Fsomeone%2Fcrate", "https://github.com/opencolin/%2E%2E%2Fsomeone",
    "https://github.com/opencolin/...git", "https://github.com/opencolin/.git", `https://github.com/a/b/tree/${"0".repeat(40)}/crate`,
    "http://github.com/a/b", "https://github.com/a/b/tree/--upload-pack=x", "--upload-pack=x", "not a url",
  ]) expect(parseRepoAddress(link)).toBeUndefined();
});

test("builds only your own repositories until you list other owners", () => {
  const mine = parseRepoAddress("https://github.com/OpenColin/rattle-101")!;
  const theirs = parseRepoAddress("https://github.com/someone/crate")!;
  const elsewhere = parseRepoAddress("https://gitlab.com/opencolin/crate")!;
  const env = (RATTLE_BOUNDARY_OWNERS?: string) => ({ RATTLE_BOUNDARY_OWNERS }) as NodeJS.ProcessEnv;
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env()))).toEqual([true, false, false]);
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env("opencolin, someone")))).toEqual([true, true, false]);
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env("*")))).toEqual([true, true, true]);
});

test("git can't read a listing's link as an option", async () => {
  let argv: string[] = [];
  const execute: Runner = async args => { argv = args; return { code: 0, log: "", timedOut: false }; };
  await gitClone("https://github.com/a/b", "dest", { ref: "main", execute });
  expect(argv).toEqual(["git", "clone", "--depth", "1", "--branch", "main", "--", "https://github.com/a/b", "dest"]);
});
