import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dueListings, hasProvedBadge, parseProjects, parseRepoAddress, readListing, report, type CrateAttestation,
} from "../src/lib/proof-boundary-core.js";
import { checkListing, collectBuildFiles, type Runner } from "../src/lib/proof-boundary-run.js";
import { bazel, elf, write } from "./stand-ins.js";

let workspace: string;
beforeEach(async () => { workspace = await mkdtemp(join(tmpdir(), "listing-")); });
afterEach(() => rm(workspace, { recursive: true, force: true }));

const commit = "a".repeat(40);
const address = (path: string) => parseRepoAddress(`https://github.com/${path}`)!;

/** Checks a listing whose repository holds `files`, or whose clone fails with the words given instead. */
async function check(
  path: string, files: Record<string, string> | string,
  { outcome, cratePath }: { outcome?: Parameters<typeof bazel>[0]; cratePath?: string } = {},
) {
  const prover = bazel(outcome);
  const cloned: string[] = [];
  let git: string[] = [];
  const execute: Runner = async (argv, ...rest) => {
    if (argv[0] !== "git") return prover.execute(argv, ...rest);
    if (argv[1] !== "clone") return { code: 0, log: `${commit}\n`, timedOut: false };
    cloned.push(argv.at(-1)!);
    git = argv;
    if (typeof files === "string") return { code: 128, log: `Cloning into '/tmp/private-path'...\n${files}`, timedOut: files === "" };
    await write(argv.at(-1)!, files);
    return { code: 0, log: "", timedOut: false };
  };
  const phases: string[] = [];
  const result = await checkListing({ address: address(path), execute, bazelWorkspace: workspace, onPhase: phase => phases.push(phase), cratePath });
  for (const folder of cloned) expect(await readdir(folder).catch(() => "gone")).toBe("gone");
  return { result, cloned, git, phases, seen: prover.seen };
}

const tell = (result: CrateAttestation, claimedBoundary?: string, hasBadge?: boolean) => report({
  projectId: "7", repoUrl: "https://github.com/a/b", claimedBoundary, hasBadge, verifiedAt: new Date("2026-01-04T03:00:00.000Z"),
  bucket: "bucket", runId: "run_1", toolchain: { image: "img@sha256:x", upstreamRevision: "rev" }, check: result,
});

const program = { "BUILD.bazel": 'rattle_binary(name = "b", axioms = ["Prim.Axiom.lem"])', "src/main.rt": "fn main() {}" };

test("a passing proof is published with the crate and the commit it is about", async () => {
  const { result, phases, cloned } = await check("a/b", { "crates/x/BUILD.bazel": program["BUILD.bazel"], "crates/x/src/main.rt": "" });
  expect(phases).toEqual(["cloning", "proving"]);
  expect(cloned[0]).toEndWith("/b");
  const { key, receipt, patch } = tell(result, "AnTT Kernel Checked");
  expect(patch).toEqual({
    verified_boundary: "Verified to x86", verified_at: "2026-01-04T03:00:00.000Z", proof_receipt_url: "s3://bucket/receipts/7/run_1.json",
    axiom_list: ["Prim.Axiom.lem"], mismatch: false, verification_status: "attested",
    repo_url: "https://github.com/a/b", crate_path: "crates/x", crate: "b", commit,
  });
  expect(key).toBe("receipts/7/run_1.json");
  expect(receipt).toEqual({
    ...patch!, schema: "rattle.skin/proof-receipt@1", project_id: "7", claimed_boundary: "AnTT Kernel Checked",
    published: true, trigger_run_id: "run_1",
    evidence: {
      proofsChecked: true, elfProduced: true, verdictMatches: true, skippedReason: undefined, buildLogTail: "log",
      entry: expect.stringMatching(/^\/\/hostbuild\/attest_\w+\/crates\/x:b$/),
    },
    toolchain: { image: "img@sha256:x", upstreamRevision: "rev", compiler: "bazel build, in the toolchain's own workspace" },
  });
});

test("only a listing that claims a proof is told that the bot couldn't confirm one", async () => {
  const { result } = await check("a/b", program, { outcome: { code: 1, log: "private log" } });
  for (const claim of ["Verified to x86", "AnTT Kernel Checked"]) {
    const { patch } = tell(result, claim);
    expect(patch).toMatchObject({
      verification_status: "failed", verified_boundary: null, verification_error: "The proved build failed.", mismatch: true, axiom_list: [],
    });
    expect(JSON.stringify(patch)).not.toContain("private");
  }
  for (const claim of ["Unproved / Utility", "Spec Check Only", "Proposed / RFC", undefined]) {
    const { patch, receipt } = tell(result, claim);
    expect(patch).toBeUndefined();
    expect(receipt).toMatchObject({ published: false, verification_error: "The proved build failed.", evidence: { buildLogTail: "private log" } });
    // But a badge that we gave earlier mustn't outlive the proof it stands for.
    expect(tell(result, claim, true)).toMatchObject({ patch: { verification_status: "failed", verified_boundary: null }, receipt: { published: true } });
  }
});

test("knows which listings show a proof from an earlier check", () => {
  const projects = parseProjects([
    { id: 1, repo_url: "https://github.com/a/b", verified_boundary: "Verified to x86" }, { id: 2, repo_url: "https://github.com/a/b", verified_boundary: "AnTT Kernel Checked" },
    { id: 3, repo_url: "https://github.com/a/b", verified_boundary: "Unproved" }, { id: 4, repo_url: "https://github.com/a/b" },
  ]);
  expect(["1", "2", "3", "4", "5"].map(id => hasProvedBadge(projects, id))).toEqual([true, true, false, false, false]);
});

test("a repository with no Rattle source is unproved, unless it says it is proved", async () => {
  const { result } = await check("a/b", { "README.md": "", "src/main.rs": "fn main() {}", "node_modules/x/src/main.rt": "" });
  expect(tell(result).patch).toMatchObject({ verified_boundary: "Unproved", verification_status: "attested", mismatch: false });
  expect(tell(result, "Verified to x86").patch).toMatchObject({ verified_boundary: null, verification_error: "The repository has no Rattle source." });
  // With source that the bot can't make a crate of, it doesn't say that there is none.
  const { result: scattered } = await check("a/b", { "kernel/utf8.rt": "", "kernel/proofs/Lib.antt": "" });
  expect(tell(scattered, "Spec Check Only").patch).toBeUndefined();
  expect(tell(scattered, "Unproved / Utility").patch).toMatchObject({ verified_boundary: "Unproved", mismatch: false });
  expect(tell(scattered, "AnTT Kernel Checked").patch).toMatchObject({ verification_error: "The bot couldn't find a Rattle crate to check." });
  const off = await check("a/b", { ...program, "BUILD.bazel": 'rattle_binary(name = "b", proved = False)' });
  expect(tell(off.result, "Verified to x86").patch).toMatchObject({ verified_boundary: "Unproved", verification_status: "attested", mismatch: true });
});

test("only a repository that isn't there counts against a listing, and git's own words stay private", async () => {
  for (const words of [
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled", "fatal: repository 'https://github.com/a/b/' not found",
    "fatal: Remote branch dev not found in upstream origin",
  ]) {
    const { result } = await check("a/b", words);
    const { patch, receipt } = tell(result, "Verified to x86");
    expect(patch).toMatchObject({ verification_status: "failed", verification_error: "The repository or its branch couldn't be found." });
    expect(JSON.stringify(patch)).not.toContain("private");
    expect(receipt.evidence.buildLogTail).toContain(words);
    expect(tell(result, "Unproved / Utility").patch).toBeUndefined();
  }
  // The network, or GitHub. Trigger tries once more, and the hub isn't told.
  for (const words of ["fatal: unable to access: Could not resolve host: github.com", "error: The requested URL returned error: 503", ""]) {
    await expect(check("a/b", words)).rejects.toMatchObject({ worthRetrying: true });
  }
  expect((await check("a/b/tree/dev", program)).git).toEqual(["git", "clone", "--depth", "1", "--branch", "dev", "--", "https://github.com/a/b", expect.any(String)]);
});

test("finds the crate when a listing doesn't say where it is", async () => {
  const found = async (files: Record<string, string>, cratePath?: string) => {
    const { result, seen } = await check("a/my-app.git", files, { cratePath });
    return [result.cratePath, seen.argv[2]?.replace(/attest_\w+/, "ID") ?? result.skippedReason];
  };
  const crate = 'rattle_library(name = "till")';
  // The shallowest folder that declares one, whatever else mentions Rattle.
  expect(await found({
    "BUILD.bazel": 'rattle_logic(name = "logic")', "tools/BUILD.bazel": 'cc_library(name = "c")',
    "deep/er/BUILD.bazel": crate, "deep/er/src/lib.rt": "", "till/BUILD.bazel": crate, "till/src/lib.rt": "",
  })).toEqual(["till", "//hostbuild/ID/till:till"]);
  // A crate with its proofs on comes before one without.
  expect(await found({
    "bench/BUILD.bazel": 'rattle_binary(name = "bench", proved = False)', "bench/src/main.rt": "", "till/BUILD.bazel": crate, "till/src/lib.rt": "",
  })).toEqual(["till", "//hostbuild/ID/till:till"]);
  // rattlec needs no build file. The crate is then named after its folder: here, the repository.
  expect(await found({ "src/main.rt": "", "proofs/Lib.antt": "" })).toEqual([".", "//hostbuild/ID:my_app"]);
  // Declared by a macro, so there is a crate, but not one we can read.
  expect(await found({ "app/BUILD.bazel": 'load("@rattle//x.bzl", "app")\napp(name = "app")', "app/src/main.rt": "" })).toEqual(["app", "unsupported-build-file"]);
  for (const path of ["./x/", "x/BUILD.bazel", "x"]) {
    expect(await found({ "x/BUILD.bazel": crate, "x/src/lib.rt": "", ...program }, path)).toEqual(["x", "//hostbuild/ID/x:till"]);
  }
  expect(await found({ "x/BUILD.bazel": crate, "x/src/lib.rt": "", ...program }, "BUILD.bazel")).toEqual([".", "//hostbuild/ID:b"]);
});

test("looks at build files in a fixed order, so that a project keeps its crate", async () => {
  await write(workspace, { "b/BUILD": "", "a/BUILD": "", "c/BUILD": "", "vendor/x/BUILD": "", ".git/BUILD": "" });
  expect((await collectBuildFiles(workspace)).map(file => file.path)).toEqual(["a/BUILD", "b/BUILD", "c/BUILD"]);
});

test("Rattle's own demos are checked in the toolchain's copy of Rattle, by the programs their READMEs name", async () => {
  const listing = "anthropics/rattle/tree/main/rattle/examples/zlib";
  const { result, cloned, phases, seen } = await check(listing, {});
  expect([cloned, phases]).toEqual([[], ["proving"]]);
  expect(seen.cwd).toBe(workspace);
  expect(seen.argv).toEqual([
    "/usr/local/bin/bazel", "build", "//examples/zlib/benchmark/drivers/rattle:driver", "//examples/zlib/compress:compress",
    "//examples/zlib/decompress:decompress", "//examples/zlib/reference:reference", "//examples/zlib/round_trip:round_trip", "//examples/zlib/sized:sized",
  ]);
  expect(tell(result, "Verified to x86").patch).toMatchObject({
    verified_boundary: "Verified to x86", mismatch: false, crate_path: "rattle/examples/zlib", commit: "3237c1496bb7566637d2bacf51c67d8c984d4e56",
  });
  // Every program has to pass, not just one of them.
  const last = (it: object) => ({ leaves: (label: string) => label.endsWith(":sized") ? it : { theorem: "checked", program: elf, verdict: elf } });
  const badge = async (it: object) => {
    await rm(join(workspace, "bazel-bin"), { recursive: true });
    return tell((await check(listing, {}, { outcome: last(it) })).result, "Verified to x86").patch?.verified_boundary;
  };
  expect(await badge({ theorem: "checked", program: elf, verdict: "" })).toBe("AnTT Kernel Checked");
  await expect(badge({ program: elf, verdict: elf })).rejects.toThrow("left no theorem");
  expect((await check("anthropics/rattle/tree/main/rattle/examples/ray_tracer", {})).seen.argv.slice(2)).toEqual(["//examples/ray_tracer/demo:demo"]);
});

test("a demo needs no owner on the list, and nobody else's code counts as one", () => {
  const nobody = { RATTLE_BOUNDARY_OWNERS: "opencolin" } as NodeJS.ProcessEnv;
  const may = (path: string, cratePath?: string) => !readListing(`https://github.com/${path}`, cratePath, nobody).skipped;
  expect(may("anthropics/rattle/tree/main/rattle/examples/zlib")).toBeTrue();
  expect(may("anthropics/rattle", "rattle/examples/ray_tracer/")).toBeTrue();
  expect(may("opencolin/rattle-101")).toBeTrue();
  for (const path of [
    "someone/rattle/tree/main/rattle/examples/zlib", "anthropics/rattle", "anthropics/rattle/tree/main/rattle/library/std",
    // GitHub shows a fork's commits under the original's address.
    "anthropics/rattle/tree/416da574ec/rattle/examples/zlib", "anthropics/rattle/tree/evil/rattle/examples/zlib",
  ]) expect(may(path)).toBeFalse();
  expect(may("anthropics/rattle/tree/416da574ec/x", "rattle/examples/zlib")).toBeFalse();
  expect(readListing("https://github.com/a/b/issues/1", undefined, nobody)).toEqual({ skipped: "The listing doesn't link to a repository." });
  expect(readListing("https://github.com/a/b", undefined, nobody)).toEqual({ skipped: "The owner isn't in RATTLE_BOUNDARY_OWNERS." });
});

test("the weekly sweep takes the listings that are allowed and due, whatever else the hub sends", () => {
  const now = new Date("2026-02-01T03:00:00.000Z");
  const repo_url = "https://github.com/opencolin/x";
  const projects = parseProjects([
    { id: 1, repo_url }, { id: 2, repo_url, verified_at: "2026-01-20T03:00:00.000Z" }, { id: 3, repo_url, verified_at: "2025-12-01T03:00:00.000Z" },
    { id: 4, repo_url: "https://github.com/someone/x" }, { id: 5, repo_url: "https://github.com/opencolin/x/issues/1" },
    { id: 6, repo_url: "https://github.com/anthropics/rattle", crate_path: "rattle/examples/zlib" }, { id: 7, repo_url, crate_path: "" },
    // One listing that the task would refuse mustn't stop the sweep for the rest.
    { id: 8, repo_url, crate_path: "x".repeat(513) },
  ]);
  expect(dueListings(projects, now, { RATTLE_BOUNDARY_OWNERS: "opencolin" } as NodeJS.ProcessEnv).map(project => project.id)).toEqual(["1", "3", "6", "7"]);
});
