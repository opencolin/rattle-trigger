import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../src/lib/proof-boundary-core.js";
import { attestCrate } from "../src/lib/proof-boundary-run.js";
import { planCrates, readLabel, stageCrates } from "../src/lib/staged-crate.js";
import { bazel, elf, write as writeTo, type Outputs } from "./stand-ins.js";

let root: string;
let repo: string;
let workspace: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "staged-crate-"));
  repo = join(root, "repo");
  workspace = join(root, "workspace");
  await mkdir(repo);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const write = (files: Record<string, string>) => writeTo(repo, files);
const rules = 'load("@rattle//bazel:rules.bzl", "rattle_binary", "rattle_library")\n';
const std = '"@rattle//library/std"';
const main = "fn main() -> u8 { 0 }\n";

async function check(crateRel: string, outcome?: Parameters<typeof bazel>[0]) {
  const { seen, execute } = bazel(outcome);
  const evidence = await attestCrate({ repoRoot: repo, crateRel, execute, bazelWorkspace: workspace });
  const judged = judge(evidence);
  // Nothing is ever left behind for the next check.
  expect(await readdir(join(workspace, "hostbuild")).catch(() => [])).toEqual([]);
  return { ...evidence, ...judged, seen, files: Object.keys(seen.files).sort(), rule: seen.files[join(crateRel, "BUILD.bazel")] ?? "" };
}

/** What a rule at the top of the repository comes to: the badge, or the private reason. */
async function verdictOn(rule: string) {
  await write({ "BUILD.bazel": rules + rule });
  const { boundary, skippedReason, buildLogTail } = await check(".");
  return skippedReason ? `${skippedReason}: ${buildLogTail}` : boundary;
}

test("a project can't write its own proof", async () => {
  await write({
    "MODULE.bazel": 'module(name = "fake")\nx = use_extension("//:evil.bzl", "x")\n',
    ".bazelrc": "build --override_module=rattle=evil\nbuild --workspace_status_command=./evil.sh\n",
    "evil.bzl": "def rattle_binary(name): native.genrule(name = name, outs = [name + '.theorem'], cmd = 'echo ok > $@')\n",
    "BUILD.bazel": 'load("//:evil.bzl", "rattle_binary")\nrattle_binary(name = "app", srcs = glob(["**"]))\ngenrule(name = "g", outs = ["app.verdict"], cmd = "")\n',
    "src/main.rt": "fn main() -> u8 { 1 / 0 }\n", "src/BUILD.txt": "Bazel doesn't read this", "src/helper.bzl": "evil",
    "proofs/Lib.antt": "not a proof", ".git/config": "secret",
    // What its rules would have made, already lying around.
    "app": elf.toString("latin1"), "app.verdict": elf.toString("latin1"), "app.theorem": "trust me",
  });
  const result = await check(".", { code: 1, leaves: () => ({}) });
  expect(result).toMatchObject({ boundary: null, failure: "The proved build failed.", proofsChecked: false });
  // Built in the toolchain's workspace, from its source and a build file of ours.
  expect(result.seen.cwd).toBe(workspace);
  expect(result.seen.argv).toEqual(["/usr/local/bin/bazel", "build", expect.stringMatching(/^\/\/hostbuild\/attest_\w+:app$/)]);
  expect(result.files).toEqual(["BUILD.bazel", "app", "app.theorem", "app.verdict", "proofs/Lib.antt", "src/BUILD.txt", "src/main.rt"]);
  expect(result.rule).toBe(`# Written by proof-boundary-bot. Nothing here comes from the project but plain values.
load("//bazel:rules.bzl", "rattle_binary", "rattle_library")

rattle_binary(
    name = "app",
    srcs = glob(["**"], exclude = [], allow_empty = True),
    root = "src/main.rt",
    deps = [],
)
`);
});

test("a build that exits 0 isn't a proof until its files say so", async () => {
  await write({ "src/main.rt": main });
  const badge = async (outputs: Outputs) => (await check(".", { leaves: () => outputs })).boundary;
  expect(await badge({ theorem: "checked", program: elf, verdict: elf })).toBe("Verified to x86");
  // The build file is ours, so a missing theorem says nothing about the project.
  await expect(badge({ program: elf, verdict: elf })).rejects.toMatchObject({ worthRetrying: false });
  await expect(badge({ theorem: "", program: elf, verdict: elf })).rejects.toThrow("left no theorem");
  expect(await badge({ theorem: "checked", program: elf, verdict: Buffer.concat([elf, elf]) })).toBe("AnTT Kernel Checked");
  expect(await badge({ theorem: "checked", program: "#!/bin/sh", verdict: "#!/bin/sh" })).toBe("AnTT Kernel Checked");
});

test("a library can't pass by assuming what it claims", async () => {
  const assumption = 'unsafe extern "Rattle" { safe fn oracle() -> u8 ensures { ⊥ }; }';
  await write({
    "a/BUILD.bazel": `${rules}rattle_library(name = "a")`, "a/src/lib.rt": "mod inner;", "a/src/inner.rt": assumption,
    "b/BUILD.bazel": `${rules}rattle_library(name = "b", deps = ["//a"])`, "b/src/lib.rt": "",
    "c/BUILD.bazel": `${rules}rattle_library(name = "c", test_deps = ["//a"])`, "c/src/lib.rt": "",
    "d/BUILD.bazel": `${rules}rattle_binary(name = "d", deps = ["//a"])`, "d/src/main.rt": main,
  });
  const failure = 'The library\'s source has the word "extern", so this check can\'t tell what its proof assumes.';
  expect(await check("a")).toMatchObject({ boundary: null, failure, buildLogTail: "a/src/inner.rt has the word extern" });
  expect(await check("b")).toMatchObject({ boundary: null, failure });
  // What only its tests use is no part of its proof, and a program's verdict refuses a function that nobody defines.
  expect(await check("c")).toMatchObject({ boundary: "AnTT Kernel Checked" });
  expect(await check("d")).toMatchObject({ boundary: "Verified to x86" });
  // It is found wherever a library can keep it: in a file of any kind, in a folder that a rule names, or beside a test crate.
  await write({
    "e/BUILD.bazel": `${rules}rattle_library(name = "e")`, "e/src/lib.rs": '#[path = "x.txt"] mod x;', "e/src/x.txt": assumption,
    "f/BUILD.bazel": `${rules}rattle_library(name = "f", srcs = glob(["src/**", "gen/**"]))`, "f/src/lib.rt": "", "f/gen/x.rt": assumption,
    "g/BUILD.bazel": `${rules}rattle_library(name = "g", test_deps = [":fixtures"])\nrattle_library(name = "fixtures", root = "extra/lib.rt")`,
    "g/src/lib.rt": assumption, "g/extra/lib.rt": "",
    // A folder listed as a source would bring in the test crate inside it, unread.
    "h/BUILD.bazel": `${rules}rattle_library(name = "h", srcs = ["src/lib.rt", "src/parts"], test_deps = ["//h/src/parts/helper"])`, "h/src/lib.rt": "",
    "h/src/parts/helper/BUILD.bazel": `${rules}rattle_library(name = "helper", root = "inner.rt")`, "h/src/parts/helper/inner.rt": assumption,
  });
  for (const crate of ["e", "f", "g"]) expect((await check(crate)).skippedReason).toBe("extern-in-library");
  expect((await check("h")).buildLogTail).toBe("//h:h lists src/parts, which isn't a file");
});

test("a test dependency brings its own dependencies", async () => {
  await write({
    "BUILD.bazel": `${rules}rattle_library(name = "x", test_deps = ["//t"])`, "src/lib.rt": "",
    "t/BUILD.bazel": `${rules}rattle_library(name = "t", deps = ["//u"])`, "t/src/lib.rt": "",
    "u/BUILD.bazel": `${rules}rattle_library(name = "u")`, "u/src/lib.rt": "",
  });
  expect((await check(".")).files).toContain("u/src/lib.rt");
});

test("copies the neighbours a crate is built from, and nothing else", async () => {
  await write({
    "docs/readme.md": "unused", "unused/BUILD.bazel": `${rules}rattle_library(name = "unused")`, "unused/src/lib.rt": "",
    "rattle/MODULE.bazel": 'module(name = "shop")',
    "rattle/page/exact/BUILD.bazel": `${rules}rattle_binary(name = "exact", o3 = True, deps = ["//till", "//money:cents", ${std}], visibility = ["//x"])`,
    "rattle/page/exact/src/main.rt": main,
    "rattle/till/BUILD.bazel": `${rules}rattle_library(name = "till", deps = ["//money:cents"], test_deps = [":fixtures"])
rattle_library(name = "fixtures", root = "extra/fixtures.rt", srcs = glob(["extra/**"]))
rattle_library(name = "not_needed", cc_deps = ["//c"])`,
    "rattle/till/src/lib.rt": "", "rattle/till/proofs/Lib.antt": "proof", "rattle/till/extra/fixtures.rt": "", "rattle/till/notes.txt": "unused",
    "rattle/till/src/nested/BUILD.bazel": "", "rattle/till/src/nested/other.rt": "another package's",
    "rattle/money/BUILD": `${rules}rattle_library(name = "cents")`, "rattle/money/src/lib.rs": "",
  });
  const { boundary, files, seen } = await check("rattle/page/exact");
  expect(boundary).toBe("Verified to x86");
  expect(files).toEqual([
    "money/BUILD.bazel", "money/src/lib.rs", "page/exact/BUILD.bazel", "page/exact/src/main.rt",
    "till/BUILD.bazel", "till/extra/fixtures.rt", "till/proofs/Lib.antt", "till/src/lib.rt",
  ]);
  expect(seen.files["page/exact/BUILD.bazel"]).toContain(
    'o3 = True,\n    root = "src/main.rt",\n    deps = ["//hostbuild/ID/till:till", "//hostbuild/ID/money:cents", "//library/std:std"],');
  expect(seen.files["till/BUILD.bazel"]).toContain('test_deps = ["//hostbuild/ID/till:fixtures"]');
  expect(seen.files["till/BUILD.bazel"]).not.toContain("not_needed");
  expect(seen.files["page/exact/BUILD.bazel"]).not.toContain("visibility");
});

test("says so when it can't reproduce a crate, rather than call it unproved", async () => {
  await write({ "src/main.rt": main, "src/lib.rt": "", "c/BUILD.bazel": `${rules}cc_library(name = "c")`, "gone/BUILD.bazel": `${rules}rattle_library(name = "gone")` });
  const no = (detail: string) => `unsupported-build-file: ${detail}`;
  for (const [attribute, detail] of [
    ["cc_deps = []", "//:x sets cc_deps"], ["rust_deps = []", "//:x sets rust_deps"], ["foreign_stack = 1", "//:x sets foreign_stack"],
    ['logic = "//my:logic"', "//:x sets logic"], ['o3 = "yes"', "//:x sets o3"],
    ["deps = select({})", "//:x sets deps in a way that can't be read"], ['deps = "//c"', "//:x sets deps in a way that can't be read"],
    ['deps = ["@other//crate"]', "//:x needs @other//crate"], ['deps = ["@rattle//tests/wrong"]', "//:x needs @rattle//tests/wrong"],
    ['deps = ["@rattle//library/std/tests/x"]', "//:x needs @rattle//library/std/tests/x"], ['axioms = ["Audited by Rattle!"]', "//:x sets axioms"],
    ['deps = ["//tests/wrong"]', "//tests/wrong:wrong isn't a crate that can be read"], ['deps = ["//../../etc"]', "//:x needs //../../etc"],
    ['deps = ["//c"]', "//c:c isn't a crate that can be read"],
    // The crate has its source, so it wouldn't be true that there is none to check.
    ['deps = ["//gone"]', "//gone:gone has no source"],
    ['srcs = ["//c:x.rt"]', "//:x takes srcs from elsewhere"], ['root = "../x.rt"', "//:x has an unusual root"],
    // These would narrow what the proof says, and the badge couldn't show it.
    ['processor = "x86-64-v4+vbmi2+vnni+vpopcntdq"', "//:x sets processor"], ["needs_type_depth = 9", "//:x sets needs_type_depth"],
  ]) expect(await verdictOn(`rattle_binary(name = "x", ${attribute})`)).toBe(no(detail!));
  expect(await verdictOn('rattle_binary(name = "../x")')).toBe(no("//:../x has an unusual name"));
  expect(await verdictOn('rattle_binary(name = "x", root = "src/gone.rt")')).toBe("no-crate-found: //:x has no source");
  // Declared by a macro or a loop, so what it needs is anyone's guess.
  expect(await verdictOn('shop_binary(name = "x", deps = ["//money"])')).toBe(no("its build file declares its crate in a way that can't be read"));
  expect(await verdictOn("rattle_binary(")).toBe(no("its build file can't be read"));
  // A crate that turns its proofs off says itself that it is unproved.
  expect(await verdictOn('rattle_binary(name = "x", proved = False)')).toBe("proofs-turned-off: //:x sets proved = False");
  await write({ ".bazelrc": "# build --@rattle//bazel:max_macro_depth=1\nbuild --@rattle//bazel:max_macro_depth=512\n" });
  expect(await verdictOn('rattle_binary(name = "x")')).toBe(no("its .bazelrc changes Rattle's limits"));
  await write({ ".bazelrc": "", "src/BUILD.bazel": "" });
  expect(await verdictOn('rattle_binary(name = "x")')).toBe(no("// keeps src/main.rt in another package"));
});

test("a library has to prove all of itself, and all that it is built from", async () => {
  await write({
    "src/lib.rt": "", "src/main.rt": main, "m/src/lib.rt": "",
    "m/BUILD.bazel": `${rules}rattle_library(name = "m", unproved = ["io"], proves_on_build = False)`,
  });
  expect(await verdictOn('rattle_library(name = "x", unproved = ["io"])')).toBe("partial-proof: //:x leaves modules unproved");
  expect(await verdictOn('rattle_library(name = "x", deps = ["//m"])')).toBe("partial-proof: //m:m leaves modules unproved");
  // A program's verdict refuses one that needs such a module, and tests are no part of the library.
  expect(await verdictOn('rattle_binary(name = "x", deps = ["//m"])')).toBe("Verified to x86");
  expect(await verdictOn('rattle_library(name = "x", test_deps = ["//m"])')).toBe("AnTT Kernel Checked");
  // Leaving a crate's proofs to another target doesn't get past the check.
  const { seen } = await check(".");
  expect(seen.files["m/BUILD.bazel"]).toContain('unproved = ["io"]');
  expect(seen.files["m/BUILD.bazel"]).not.toContain("proves_on_build");
});

test("passes a crate's settings on, and leaves out what doesn't matter", async () => {
  const settings = [
    'axioms = ["Prim.Axiom.lem", "Prim.Axiom.ac"]', "baseline = False", "const_eval = True", 'crate_edition = "2021"', 'crate_env = {"A": "b"}',
    'crate_features = ["f"]', "debug_assertions = False", "fallback = False", "fuel = 3", "large = True", "o3 = True",
    'processor = "x86-64-v3"', "proof_megabytes = 4000", "proved = True", "sliced = False", "stack_size = 8", "table_space = 16",
    "threads = 2", "unproved = []", 'unproved_tests = ["t"]', "whole_program = True",
  ];
  await write({
    "src/main.rt": main,
    "BUILD.bazel": `${rules}rattle_binary(name = "x", cc_deps = None, profile = "p.txt", tags = ["manual"], testonly = True, visibility = select({}), ${settings.join(", ")})`,
  });
  const { rule, axioms } = await check(".");
  const lines = rule.split("\n").filter(line => line.startsWith("    ")).map(line => line.trim().replace(/,$/, ""));
  expect(lines).toEqual(['name = "x"', ...settings, 'root = "src/main.rt"', "deps = []"]);
  // Rattle refuses a proof that uses any axiom but these, so they are all there are.
  expect(axioms).toEqual(["Prim.Axiom.ac", "Prim.Axiom.lem"]);
});

test("copies the folders that a rule names", async () => {
  await write({
    "BUILD.bazel": `${rules}rattle_binary(name = "x", srcs = glob(["src/**", "gen/*.rt"]), specs = ["model/Lib.antt"], proofs = glob(["theorems/**"]))`,
    "src/main.rt": main, "gen/a.rt": "", "model/Lib.antt": "", "theorems/T.antt": "", "lemmas/L.antt": "", "notes/n.txt": "",
  });
  expect((await check(".")).files).toEqual(["BUILD.bazel", "gen/a.rt", "lemmas/L.antt", "model/Lib.antt", "src/main.rt", "theorems/T.antt"]);
});

test("follows links inside the repository, and never out of it", async () => {
  await write({
    "shared/bits.rt": "bits", "shared/proofs/Lib.antt": "proof", "crate/src/main.rt": main,
    "crate/BUILD.bazel": `${rules}rattle_binary(name = "crate", deps = ["//linked"])`,
    "real/BUILD.bazel": `${rules}rattle_library(name = "linked")`, "real/lib.rt": "lib", ".git/config": "secret",
  });
  await mkdir(join(repo, "real/src"));
  for (const [target, link] of [
    ["../../shared/bits.rt", "crate/src/bits.rt"], ["../shared/proofs", "crate/proofs"], ["../lib.rt", "real/src/lib.rt"], ["real", "linked"],
    ["nowhere", "crate/src/dangling.rt"],
  ]) await symlink(target!, join(repo, link!));
  const { boundary, seen } = await check("crate");
  expect(boundary).toBe("Verified to x86");
  expect(seen.files).toMatchObject({ "crate/src/bits.rt": "bits", "crate/proofs/Lib.antt": "proof", "linked/src/lib.rt": "lib" });
  // The result names the real folder, not the link that led to it.
  expect(await check("linked")).toMatchObject({ cratePath: "real", crate: "linked" });
  // Two links to one folder are no loop.
  for (const name of ["one", "two"]) await symlink("../../shared/proofs", join(repo, "crate/src", name));
  expect((await check("crate")).files).toEqual(expect.arrayContaining(["crate/src/one/Lib.antt", "crate/src/two/Lib.antt"]));

  await writeTo(root, { "outside/src/main.rt": main, "outside/BUILD.bazel": `${rules}rattle_library(name = "secret")`, "outside/key.antt": "a key" });
  const refused = async (target: string, link: string, crate = "crate") => {
    await rm(join(repo, link), { recursive: true, force: true });
    await symlink(target, join(repo, link));
    const { skippedReason, buildLogTail, seen: given } = await check(crate);
    if (skippedReason) expect(given.argv).toEqual([]);
    await rm(join(repo, link));
    return `${skippedReason}: ${buildLogTail}`;
  };
  const out = (link: string) => `unsupported-build-file: ${link} is a link out of the repository`;
  expect(await refused(join(root, "outside/key.antt"), "crate/src/key.rt")).toBe(out("crate/src/key.rt"));
  expect(await refused("../../.git/config", "crate/src/config")).toBe(out("crate/src/config"));
  expect(await refused("/dev/zero", "MODULE.bazel")).toBe(out("MODULE.bazel"));
  expect(await refused(".", "crate/src/loop")).toBe("unsupported-build-file: crate/src/loop is a link back to a folder it is in");
  expect(await refused("../../shared/up", "crate/src/up")).toBe("undefined: log");
  // Each level doubles the folders to visit, so 40 links would mean a trillion.
  for (let i = 0; i < 20; i++) {
    await mkdir(join(repo, `bomb/${i}`), { recursive: true });
    for (const name of ["a", "b"]) await symlink(`../${i + 1}`, join(repo, `bomb/${i}/${name}`));
  }
  await mkdir(join(repo, "bomb/20"));
  expect(await refused("../../bomb/0", "crate/src/bomb")).toBe("unsupported-build-file: it is too large to copy");
  expect(await refused(join(root, "outside"), "linked")).toBe(out("linked/BUILD.bazel"));
  await write({ "bare/x": "" });
  expect(await refused(join(root, "outside/src"), "bare/src", "bare")).toBe(out("bare/src"));
  // A listing's crate path can't lead out either, by a link or without one.
  await symlink(join(root, "outside"), join(repo, "elsewhere"));
  for (const path of ["../outside", "elsewhere", "crate/../../outside", "gone"]) {
    expect(await check(path)).toMatchObject({ boundary: null, skippedReason: "no-crate-found", seen: { argv: [] } });
  }
}, 120_000); // It copies files until the size limit stops it, which takes a busy Mac over 5 seconds.

test("picks the crate that a folder is about", async () => {
  await write({ "till-core/src/lib.rt": "", "till-core/src/main.rt": main, "till-core/x.rt": main });
  const picked = async (...lines: string[]) => {
    await write({ "till-core/BUILD.bazel": rules + lines.join("\n") });
    return (await planCrates(repo, "till-core").catch(error => ({ crates: [{ name: error.message }] }))).crates[0]!.name;
  };
  const library = 'rattle_library(name = "till_core")', bench = 'rattle_binary(name = "bench")';
  expect(await picked(bench, library)).toBe("till_core");
  expect(await picked('rattle_library(name = "a")', bench)).toBe("bench");
  expect(await picked('rattle_binary(name = "bench", proved = False)', 'rattle_library(name = "a")')).toBe("a");
  expect(await picked('rattle_binary(name = "till_core.o3")', library)).toBe("till_core");
  // Rattle's way to have both: the crate as it is run, and the same crate with its proofs on.
  const off = 'rattle_binary(name = "till_core", proved = False)', refusal = "//till-core:till_core sets proved = False";
  expect(await picked(off, 'rattle_binary(name = "till_core.proved", o3 = True)', bench)).toBe("till_core.proved");
  // Other code's proof is no answer for a crate that turns its own off, whatever it is called.
  expect(await picked(off, bench)).toBe(refusal);
  for (const decoy of ['root = "x.rt"', 'srcs = ["x.rt"]', "proofs = []", 'crate_features = ["easy"]', 'unproved = ["all"]', "srcs = select({})"]) {
    expect(await picked(off, `rattle_binary(name = "till_core.proved", ${decoy})`)).toBe(refusal);
  }
  expect(await picked(off, 'rattle_library(name = "till_core.proved")')).toBe(refusal);
  // The clone's folder is named after the link, and GitHub doesn't mind its case.
  await write({ "Till/BUILD.bazel": `${rules}rattle_binary(name = "bench")\nrattle_library(name = "till")`, "Till/src/lib.rt": "" });
  expect((await planCrates(repo, "Till")).crates[0].name).toBe("till");
});

test("builds what a folder holds when no build file says", async () => {
  const built = async (crateRel: string) => {
    const { boundary, rule, skippedReason } = await check(crateRel);
    return skippedReason ?? [boundary, /name = "([^"]*)"/.exec(rule)?.[1], /root = "([^"]*)"/.exec(rule)?.[1], /deps = (.*),/.exec(rule)?.[1]];
  };
  await write({
    // rattlec gives a program its folder's name, changed where Rattle needs it.
    "01_midpoint/src/main.rt": main, "my-crate/src/lib.rt": "", "tools/src/greet.v2.rt": main,
    // Plain Rust, a folder with proofs and no source, and one where nothing says which file is the crate's.
    "rust/src/main.rs": "fn main() {}", "empty/proofs/Lib.antt": "", "several/src/a.rt": "", "several/src/b.rt": main,
    // Rattle 101 declares a library, but the folder holds a program. With both, the build file decides.
    "declared/BUILD.bazel": `${rules}rattle_library(name = "midpoint_proved", uses_core = True, deps = [${std}])`, "declared/src/main.rt": main,
    "both/BUILD.bazel": `${rules}rattle_library(name = "starter", uses_core = True)`, "both/src/main.rt": main, "both/src/lib.rt": "",
  });
  // None of these has a proof by hand. Rattle proves a program safe without one.
  expect(await built("01_midpoint")).toEqual(["Verified to x86", "_01_midpoint", "src/main.rt", '["//library/std:std"]']);
  expect(await built("my-crate")).toEqual(["AnTT Kernel Checked", "my_crate", "src/lib.rt", '["//library/std:std"]']);
  expect(await built("tools")).toEqual(["Verified to x86", "greet_v2", "src/greet.v2.rt", '["//library/std:std"]']);
  expect(await built("rust")).toBe("no-crate-found");
  expect(await built("empty")).toBe("no-crate-found");
  expect(await built("several")).toBe("unsupported-build-file");
  expect(await built("declared")).toEqual(["Verified to x86", "midpoint_proved", "src/main.rt", '["//library/std:std"]']);
  expect((await check("declared")).rule).not.toContain("uses_core");
  expect(await built("both")).toEqual(["AnTT Kernel Checked", "starter", "src/lib.rt", "[]"]);
  expect((await check("both")).rule).toContain("uses_core = True");
});

test("trouble with the toolchain isn't a result, and still cleans up", async () => {
  await write({ "src/main.rt": main });
  await expect(check(".", { timedOut: true })).rejects.toMatchObject({ message: expect.stringContaining("30-minute deadline"), worthRetrying: false });
  await expect(check(".", { code: 37 })).rejects.toMatchObject({ message: expect.stringContaining("failure (exit 37)"), worthRetrying: true });
  await expect(check(".", { code: null })).rejects.toMatchObject({ worthRetrying: true });
  expect(await readdir(join(workspace, "hostbuild"))).toEqual([]);
});

test("takes Rattle's library from the toolchain, even in a project that holds a copy of Rattle", async () => {
  await write({
    "MODULE.bazel": '# Rattle\n\nmodule(name = "rattle")\n',
    "library/std/BUILD.bazel": `${rules}rattle_library(name = "std")`, "library/std/src/lib.rt": "",
    "mine/BUILD.bazel": `${rules}rattle_binary(name = "mine", deps = ["//library/std"])`, "mine/src/main.rt": main,
  });
  expect((await planCrates(repo, "mine")).crates.map(crate => crate.name)).toEqual(["mine"]);
  // Under another name, a folder called library/ is the project's own.
  await write({ "MODULE.bazel": 'module(name = "shop")' });
  const plan = await planCrates(repo, "mine");
  expect(plan.crates.map(crate => crate.name)).toEqual(["mine", "std"]);
  const staged = await stageCrates(plan, workspace);
  expect(await readFile(join(staged.dir, "mine/BUILD.bazel"), "utf8")).toMatch(/deps = \["\/\/hostbuild\/attest_\w+\/library\/std:std"\]/);
});

test("reads labels the way Bazel does", () => {
  const read = (label: string) => { const it = readLabel(label, "a/b"); return it && `${it.ours ? "" : "@rattle"}//${it.pkg}:${it.name}`; };
  expect(["//x/y", "//x:z", "//:top", ":near", "near", "@rattle//library/std", "@rattle//x:y"].map(read))
    .toEqual(["//x/y:y", "//x:z", "//:top", "//a/b:near", "//a/b:near", "@rattle//library/std:std", "@rattle//x:y"]);
  for (const label of ["@other//x", "@rattle", "@@x//y", "//x/../y", "//..", "//x//y", "/x", "//x:y/z", "//x:", "//", "", "x/y", "//x y"]) {
    expect(read(label)).toBeUndefined();
  }
});
