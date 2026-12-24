import { expect, test } from "bun:test";
import {
  checkConclusion, cloudVerifyInputSchema, normalizeCratePath, parseGitHubRepo,
  type CloudVerifyReceipt,
} from "../src/lib/cloud-verify-model.js";
import { checkRunBody, checkRunTitle, parseBuildBazel, renderCheckSummary } from "../src/lib/cloud-verify-report.js";

const basePayload = {
  repo_url: "https://github.com/acme/widget",
  ref: "feat/proofs",
  crate_path: "crates/widget",
};

test("accepts a minimal valid payload and rejects unsafe inputs", () => {
  expect(cloudVerifyInputSchema.safeParse(basePayload).success).toBeTrue();
  expect(cloudVerifyInputSchema.safeParse({
    ...basePayload,
    github: { check_run_id: 42, installation_notes: "rattle.skin" },
    callback_url: "https://ci.example.com/hook",
  }).success).toBeTrue();

  for (const bad of [
    { ...basePayload, repo_url: "git@github.com:acme/widget.git" },
    { ...basePayload, repo_url: "http://github.com/acme/widget" },
    { ...basePayload, ref: "--upload-pack=evil" },
    { ...basePayload, ref: "refs/heads/../main" },
    { ...basePayload, ref: "" },
    { ...basePayload, crate_path: "../outside" },
    { ...basePayload, crate_path: "/absolute" },
    { ...basePayload, crate_path: "a/../b" },
    { ...basePayload, callback_url: "http://insecure.example.com" },
    { extra: true },
  ]) {
    expect(cloudVerifyInputSchema.safeParse(bad).success).toBeFalse();
  }
});

test("crate paths normalize and reject traversal", () => {
  expect(normalizeCratePath(".")).toBe(".");
  expect(normalizeCratePath("crates/widget/")).toBe("crates/widget");
  expect(normalizeCratePath("a//b")).toBe("a/b");
  expect(normalizeCratePath("..")).toBeUndefined();
  expect(normalizeCratePath("a/./b")).toBeUndefined();
  expect(normalizeCratePath("/x")).toBeUndefined();
});

test("parses github.com owner/repo only", () => {
  expect(parseGitHubRepo("https://github.com/acme/widget")).toEqual({ owner: "acme", repo: "widget" });
  expect(parseGitHubRepo("https://github.com/acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
  expect(parseGitHubRepo("https://github.com/acme/widget/")).toEqual({ owner: "acme", repo: "widget" });
  expect(parseGitHubRepo("https://gitlab.com/acme/widget")).toBeUndefined();
  expect(parseGitHubRepo("https://github.com/acme")).toBeUndefined();
  expect(parseGitHubRepo("not a url")).toBeUndefined();
});

test("parses axioms, name and weakening flags from BUILD.bazel", () => {
  const info = parseBuildBazel(`
load("@rattle//bazel:rules.bzl", "rattle_binary")

rattle_binary(
    name = "axiom_listed",
    deps = ["@rattle//library/std"],
    axioms = ["Prim.Axiom.lem", "My.Logic.choice"],
)
`);
  expect(info.rule).toBe("rattle_binary");
  expect(info.name).toBe("axiom_listed");
  expect(info.crate).toBe("axiom_listed");
  expect(info.axioms).toEqual(["Prim.Axiom.lem", "My.Logic.choice"]);
  expect(info.unproved).toEqual([]);
  expect(info.provedDisabled).toBeFalse();
});

test("crate name is the rule name up to the first dot; single quotes work", () => {
  const info = parseBuildBazel(`rattle_library(name = "sift.o3", axioms = ['Prim.Axiom.lem'])`);
  expect(info.crate).toBe("sift");
  expect(info.axioms).toEqual(["Prim.Axiom.lem"]);
});

test("distinguishes absent axioms attr from an empty list, and flags weakening", () => {
  expect(parseBuildBazel(`rattle_binary(name = "clean")`).axioms).toBeNull();
  expect(parseBuildBazel(`rattle_binary(name = "clean", axioms = [])`).axioms).toEqual([]);
  const weak = parseBuildBazel(`rattle_binary(name = "weak", unproved = ["Havoc"], proved = False)`);
  expect(weak.unproved).toEqual(["Havoc"]);
  expect(weak.provedDisabled).toBeTrue();
  expect(parseBuildBazel(`sh_binary(name = "not-rattle")`).rule).toBeNull();
});

test("success requires a proved build AND a verified non-empty axiom list", () => {
  expect(checkConclusion("proved", ["Prim.Axiom.lem"])).toBe("success");
  expect(checkConclusion("proved", [])).toBe("neutral");
  expect(checkConclusion("proved", null)).toBe("neutral");
  expect(checkConclusion("proof-failed", ["Prim.Axiom.lem"])).toBe("failure");
  expect(checkConclusion("error", null)).toBe("neutral");
});

function receipt(overrides: Partial<CloudVerifyReceipt> = {}): CloudVerifyReceipt {
  return {
    runId: "run_test1",
    repoUrl: "https://github.com/acme/widget",
    ref: "main",
    headSha: "9fceb02d0ae598e95dc970b74767f19372d61af8",
    cratePath: "crates/widget",
    builder: "bazel",
    status: "proved",
    axioms: ["Prim.Axiom.lem"],
    elfSha256: "a".repeat(64),
    theoremSha256: "b".repeat(64),
    verdictSha256: "a".repeat(64),
    elapsedMs: 6_453,
    artifacts: { receipt: "runs/run_test1/receipt.json", log: "runs/run_test1/compiler.log", program: "runs/run_test1/program" },
    toolchain: { image: "ghcr.io/burkestar/rattle@sha256:f711", upstreamRevision: "3237c14", target: "x86_64-linux" },
    ...overrides,
  };
}

test("check-run summary renders verdict, axiom table, ELF hash and artifacts", () => {
  const summary = renderCheckSummary({
    receipt: receipt(), conclusion: "success", bucket: "rattle-artifacts", installationNotes: "via rattle.skin",
  });
  expect(summary).toContain("✅ **Proof passed**");
  expect(summary).toContain("| 1 | `Prim.Axiom.lem` |");
  expect(summary).toContain(`| ELF sha256 | \`${"a".repeat(64)}\` |`);
  expect(summary).toContain("s3://rattle-artifacts/runs/run_test1/receipt.json");
  expect(summary).toContain("via rattle.skin");
  expect(summary.length).toBeLessThan(65_535);
});

test("summary surfaces unproved modules, empty axioms, diagnostics and truncation", () => {
  const weak = renderCheckSummary({
    receipt: receipt({ axioms: [], unproved: ["Havoc"] }), conclusion: "neutral",
  });
  expect(weak).toContain("`axioms = []`");
  expect(weak).toContain("`Havoc`");

  const failed = renderCheckSummary({
    receipt: receipt({ status: "proof-failed", axioms: null, diagnostic: "x".repeat(10_000) }),
    conclusion: "failure",
  });
  expect(failed).toContain("❌ **Proof failed**");
  expect(failed).toContain("No `axioms` attribute");
  expect(failed).toContain("```");
  expect(failed.length).toBeLessThan(65_535);

  const missing = renderCheckSummary({ receipt: receipt({ axioms: null }), conclusion: "neutral" });
  expect(missing).toContain("limitations in `docs/cloud-verify.md`");
});

test("check-run body omits head_sha on update and sets external_id", () => {
  const create = checkRunBody({ receipt: receipt(), conclusion: "success", summary: "s", update: false });
  expect(create).toMatchObject({
    name: "Rattle proof (cloud x86-64)",
    status: "completed",
    conclusion: "success",
    external_id: "run_test1",
    head_sha: "9fceb02d0ae598e95dc970b74767f19372d61af8",
  });
  const update = checkRunBody({ receipt: receipt(), conclusion: "neutral", summary: "s", update: true });
  expect(update).not.toContainKey("head_sha");
  expect(checkRunTitle(receipt())).toBe("Proved on x86-64 · 1 axiom(s) declared");
  expect(checkRunTitle(receipt({ status: "proof-failed" }))).toBe("Proof failed on x86-64");
});
