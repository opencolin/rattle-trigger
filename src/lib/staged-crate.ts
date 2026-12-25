import type { Stats } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { readCrates, toStarlark, type CrateRule, type Glob, type Value } from "./build-file.js";

/**
 * Puts somebody else's crate under build files of our own.
 *
 * A repository's build files are code, and that code can change Rattle's rules
 * or write its "proof" itself. Rattle's threat model says so and gives the
 * answer: "Copy an untrusted library's files under a build file of your own
 * instead." So the crate, and every neighbour it imports, is copied into the
 * pinned toolchain's workspace, as rattlec does for a single crate. The build
 * files there are written here. From the originals we only read, as plain text,
 * which crates there are and what each one needs. None of them ever runs, nor
 * does any .bzl, MODULE.bazel or .bazelrc.
 */

/** Why a crate can't be rebuilt this way. The message is for the private receipt. */
export class UnsupportedCrate extends Error {
  constructor(
    readonly reason: "extern-in-library" | "no-crate-found" | "partial-proof" | "proofs-turned-off" | "unsupported-build-file",
    message: string,
  ) { super(message); }
}

type Dependency = { toolchain: string } | { pkg: string; name: string };

export interface PlannedCrate {
  /** Folder of the crate's package below the project's Bazel workspace; "" for the top. */
  pkg: string;
  name: string;
  kind: CrateRule["kind"];
  /** The file of its root module, from the package. */
  root: string;
  attributes: Map<string, Value>;
  deps: Dependency[];
  testDeps: Dependency[];
  /** Only the tests of another crate need it, so it is no part of what is proved. */
  testOnly: boolean;
}

export interface CratePlan {
  /** The clone, which nothing may lead out of. */
  repo: string;
  /** The project's Bazel workspace, which isn't always the top of the repository. */
  projectRoot: string;
  /** The checked crate's folder in the repository, whatever link led to it. */
  cratePath: string;
  /** The crate to check, then every crate of the project that it needs. */
  crates: [PlannedCrate, ...PlannedCrate[]];
  axioms: string[];
}

export interface StagedCrate {
  /** What to clean up afterwards. */
  dir: string;
  label: string;
  /** Where Bazel puts the crate's outputs. */
  output: string;
}

/** Settings that are passed on, with the type each one has to have. */
const settings: Readonly<Record<string, "boolean" | "number" | "string" | "strings" | "dict">> = {
  axioms: "strings", baseline: "boolean", const_eval: "boolean", crate_edition: "string", crate_env: "dict",
  crate_features: "strings", debug_assertions: "boolean", fallback: "boolean", fuel: "number", large: "boolean",
  o3: "boolean", processor: "string", proof_megabytes: "number", proved: "boolean", sliced: "boolean",
  stack_size: "number", table_space: "number", threads: "number", unproved: "strings", unproved_tests: "strings",
  uses_core: "boolean", whole_program: "boolean",
};
const fileAttributes = ["root", "srcs", "specs", "proofs"] as const;
/** These don't change what is proved. Without `proves_on_build`, a library's proofs are always checked. */
const ignored = new Set(["name", "profile", "proves_on_build", "tags", "testonly", "visibility"]);
/** Every machine that Rattle supports. A proof for any other says nothing of the rest. */
const processors = new Set(["", "x86-64-v3"]);
/** All that Rattle has, unless a crate brings a logic of its own. */
const axioms = new Set(["Prim.Axiom.ac", "Prim.Axiom.lem"]);

const crateFolders = ["src", "specs", "lemmas", "proofs"];
const maxCrates = 200;
const maxEntries = 20_000;
const maxBytes = 64 * 1024 * 1024;

const unsupported = (message: string) => new UnsupportedCrate("unsupported-build-file", message);
const isGlob = (value: Value): value is Glob => typeof value === "object" && value !== null && "glob" in value;
const isStrings = (value: Value): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/**
 * What is at a path, or nothing if it doesn't exist. Links are followed, as
 * Bazel follows them, but never out of the clone or into its .git folder: they
 * could lead anywhere on the worker.
 */
async function look(repo: string, path: string): Promise<{ path: string; stat: Stats } | undefined> {
  const real = await realpath(path).catch(() => undefined);
  if (real === undefined) return undefined;
  const [first] = relative(repo, real).split(sep);
  if (first === ".." || first === ".git") throw unsupported(`${relative(repo, path)} is a link out of the repository`);
  return { path: real, stat: await stat(real) };
}

const isFile = async (repo: string, path: string) => Boolean((await look(repo, path))?.stat.isFile());

async function readText(repo: string, path: string): Promise<string | undefined> {
  const found = await look(repo, path);
  if (!found?.stat.isFile()) return undefined;
  if (found.stat.size > 1_000_000) throw unsupported(`${basename(path)} is too large`);
  return readFile(found.path, "utf8");
}

async function readBuildFile(repo: string, dir: string): Promise<CrateRule[] | undefined> {
  const source = await readText(repo, join(dir, "BUILD.bazel")) ?? await readText(repo, join(dir, "BUILD"));
  if (source === undefined) return undefined;
  const crates = readCrates(source);
  if (!crates) throw unsupported("its build file can't be read");
  return crates;
}

function hasType(value: Value, type: (typeof settings)[string]): boolean {
  if (type === "strings") return isStrings(value);
  if (type === "dict") return typeof value === "object" && value !== null && "dict" in value && value.dict.every(([, item]) => typeof item === "string");
  return typeof value === type;
}

/** A path or pattern inside the package: no label, no absolute path, no "..". */
function isInside(path: string): boolean {
  return path !== "" && !/[:\\\n]|^[/@]/.test(path) && !path.split("/").includes("..");
}

const packagePattern = /^(?:(?!\.{1,2}(?:\/|$))[\w@.+-]+(?:\/(?!$)|$))*$/;
const namePattern = /^\w[\w.+-]*$/;

/** Reads a label as Bazel would from `pkg`, or returns undefined for one we can't follow. */
export function readLabel(label: string, pkg: string): { ours: boolean; pkg: string; name: string } | undefined {
  const match = /^(@rattle(?=\/\/))?(?:\/\/([^:]*))?(?::([^:]+))?$/.exec(label.includes("/") || label.includes(":") ? label : `:${label}`);
  if (!match || (match[2] === undefined && match[3] === undefined)) return undefined;
  const target = match[2] ?? pkg;
  const name = match[3] ?? target.slice(target.lastIndexOf("/") + 1);
  if (!packagePattern.test(target) || !namePattern.test(name)) return undefined;
  return { ours: match[1] === undefined, pkg: target, name };
}

/** A folder's or a file's name as a crate's, the way rattlec changes it. */
const asCrateName = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=\d)/, "_");

async function findRoot(repo: string, dir: string, stem: "main" | "lib"): Promise<string | undefined> {
  for (const root of [`src/${stem}.rs`, `src/${stem}.rt`]) if (await isFile(repo, join(dir, root))) return root;
  return undefined;
}

/** For a folder without a build file: what rattlec would build there. A .rs file could be plain Rust, so it isn't one. */
async function undeclaredCrate(repo: string, dir: string): Promise<CrateRule | undefined> {
  const src = await look(repo, join(dir, "src"));
  const files = src?.stat.isDirectory() ? (await readdir(src.path)).filter(file => file.endsWith(".rt")).sort() : [];
  const file = ["main.rt", "lib.rt"].find(it => files.includes(it)) ?? files[0];
  if (!file || !await isFile(repo, join(dir, "src", file))) return undefined;
  if (files.length > 1 && !["main.rt", "lib.rt"].includes(file)) throw unsupported("src/ has several files, and none is main.rt or lib.rt");
  const name = asCrateName(["main.rt", "lib.rt"].includes(file) ? basename(dir) : file.slice(0, -3));
  const attributes = new Map<string, Value>([["deps", ["@rattle//library/std"]], ["root", `src/${file}`]]);
  return { kind: file === "lib.rt" ? "library" : "program", name, attributes, unreadable: [] };
}

const isProved = (rule: CrateRule) => rule.attributes.get("proved") !== false;

/** Whether two rules build the same code and proofs, however they compile it. */
function isSameCrate(one: CrateRule, other: CrateRule): boolean {
  const code = ["root", "srcs", "specs", "proofs", "deps", "unproved", "crate_edition", "crate_env", "crate_features", "debug_assertions"];
  const [a, b] = [one, other].map(rule => JSON.stringify([rule.kind, rule.unreadable, code.map(name => rule.attributes.get(name) ?? null)]));
  return a === b;
}

/**
 * The crate that a folder is about: the one with its name, and after that a
 * program, which can be checked down to x86. A crate's name is its target's up
 * to the first dot, so a `till` that turns its proofs off can have a
 * `till.proved` beside it, but only if that is the same code.
 */
function pickCrate(rules: readonly CrateRule[], dir: string): CrateRule | undefined {
  // The clone's folder is named after the link, and GitHub doesn't mind its case.
  const folder = asCrateName(basename(dir)).toLowerCase();
  const named = rules.find(rule => rule.name.toLowerCase() === folder);
  if (named) {
    const twin = rules.find(rule => rule.name.split(".")[0] === named.name && isProved(rule) && isSameCrate(rule, named));
    return isProved(named) ? named : twin ?? named;
  }
  const proved = rules.filter(isProved);
  const pool = proved.length ? proved : rules;
  return pool.find(rule => rule.kind === "program") ?? pool[0];
}

async function findProjectRoot(repo: string, crateDir: string): Promise<string> {
  for (let dir = crateDir; ; dir = dirname(dir)) {
    for (const marker of ["MODULE.bazel", "WORKSPACE.bazel", "WORKSPACE"]) if (await isFile(repo, join(dir, marker))) return dir;
    if (dir === repo) return repo;
  }
}

/**
 * Whether `//library/...` means the toolchain's. It does in a crate written to
 * live in Rattle's own repository, and in a project that holds a copy of it.
 */
async function isToolchainLibrary(repo: string, projectRoot: string, pkg: string): Promise<boolean> {
  if (!pkg.startsWith("library/")) return false;
  const module = await readText(repo, join(projectRoot, "MODULE.bazel")) ?? "";
  return /^\s*module\(\s*name\s*=\s*"rattle"/m.test(module) || !await readBuildFile(repo, join(projectRoot, pkg));
}

/** Turns one rule into what we will build, refusing whatever we can't reproduce. */
async function planCrate(repo: string, projectRoot: string, pkg: string, rule: CrateRule, testOnly: boolean): Promise<PlannedCrate> {
  const dir = join(projectRoot, pkg);
  const where = `//${pkg}:${rule.name}`;
  if (!packagePattern.test(pkg) || !namePattern.test(rule.name)) throw unsupported(`${where} has an unusual name`);
  const unreadable = rule.unreadable.filter(name => !ignored.has(name));
  if (unreadable.length) throw unsupported(`${where} sets ${unreadable.join(", ")} in a way that can't be read`);

  const attributes = new Map<string, Value>();
  for (const [name, value] of rule.attributes) {
    if (ignored.has(name) || name === "deps" || name === "test_deps" || value === null) continue;
    if (name === "root") {
      if (typeof value !== "string" || !isInside(value)) throw unsupported(`${where} has an unusual root`);
    } else if ((fileAttributes as readonly string[]).includes(name)) {
      const files = isGlob(value) ? [...value.glob, ...value.exclude] : value;
      if (!isStrings(files) || !files.every(isInside)) throw unsupported(`${where} takes ${name} from elsewhere`);
      // Bazel takes a listed folder whole, with any package inside it.
      if (!isGlob(value)) for (const file of files) if (!await isFile(repo, join(dir, file))) throw unsupported(`${where} lists ${file}, which isn't a file`);
    } else if (!Object.hasOwn(settings, name) || !hasType(value, settings[name]!)
      || (name === "processor" && !processors.has(value as string))
      || (name === "axioms" && !(value as string[]).every(axiom => axioms.has(axiom)))) {
      throw unsupported(`${where} sets ${name}`);
    }
    attributes.set(name, value);
  }

  let kind = rule.kind;
  let root = attributes.get("root") as string | undefined;
  if (root === undefined) {
    root = await findRoot(repo, dir, kind === "program" ? "main" : "lib");
    // Some folders declare a library but hold a program.
    if (!root && kind === "library" && (root = await findRoot(repo, dir, "main"))) {
      kind = "program";
      attributes.delete("uses_core");
    }
  } else if (!await isFile(repo, join(dir, root))) root = undefined;
  if (!root) throw new UnsupportedCrate("no-crate-found", `${where} has no source`);

  const follow = async (name: "deps" | "test_deps"): Promise<Dependency[]> => {
    const labels = rule.attributes.get(name) ?? [];
    if (!isStrings(labels)) throw unsupported(`${where} sets ${name} in a way that can't be read`);
    return Promise.all(labels.map(async label => {
      const target = readLabel(label, pkg);
      // From the toolchain, only the standard library: Rattle's tests hold crates that are wrong on purpose.
      if (!target || (!target.ours && !/^library\/[^/]+$/.test(target.pkg))) throw unsupported(`${where} needs ${label}`);
      const inToolchain = !target.ours || await isToolchainLibrary(repo, projectRoot, target.pkg);
      return inToolchain ? { toolchain: `//${target.pkg}:${target.name}` } : { pkg: target.pkg, name: target.name };
    }));
  };
  return { pkg, name: rule.name, kind, root, attributes, deps: await follow("deps"), testDeps: await follow("test_deps"), testOnly };
}

/** Works out which crates to copy: the one in `crateRel`, and all that it needs from its own project. */
export async function planCrates(repoRoot: string, crateRel: string): Promise<CratePlan> {
  const repo = await realpath(repoRoot);
  const crateDir = await realpath(join(repo, crateRel)).catch(() => undefined);
  if (!crateDir || (crateDir !== repo && !crateDir.startsWith(repo + sep))) {
    throw new UnsupportedCrate("no-crate-found", `${crateRel} isn't a folder of the repository`);
  }
  const projectRoot = await findProjectRoot(repo, crateDir);
  const topPkg = relative(projectRoot, crateDir).split(sep).join("/");
  if (/^[^#\n]*@rattle\/\/bazel:/m.test(await readText(repo, join(projectRoot, ".bazelrc")) ?? "")) {
    throw unsupported("its .bazelrc changes Rattle's limits");
  }

  const declared = await readBuildFile(repo, crateDir);
  const undeclared = declared?.length ? undefined : await undeclaredCrate(repo, crateDir);
  if (declared && undeclared) throw unsupported("its build file declares its crate in a way that can't be read");
  const rule = undeclared ?? pickCrate(declared ?? [], crateDir);
  if (!rule) throw new UnsupportedCrate("no-crate-found", `//${topPkg} has no Rattle crate`);
  const top = await planCrate(repo, projectRoot, topPkg, rule, false);
  if (top.attributes.get("proved") === false) throw new UnsupportedCrate("proofs-turned-off", `//${topPkg}:${top.name} sets proved = False`);

  const crates: [PlannedCrate, ...PlannedCrate[]] = [top];
  const planned = new Set([`${top.pkg}:${top.name}`]);
  const packages = new Map<string, CrateRule[]>();
  const add = async (dependency: Dependency, testOnly: boolean) => {
    if ("toolchain" in dependency) return;
    const { pkg, name } = dependency;
    if (planned.has(`${pkg}:${name}`)) return;
    planned.add(`${pkg}:${name}`);
    if (crates.length === maxCrates) throw unsupported(`it needs more than ${maxCrates} crates`);
    const rules = packages.get(pkg) ?? await readBuildFile(repo, join(projectRoot, pkg)) ?? [];
    packages.set(pkg, rules);
    const found = rules.find(candidate => candidate.name === name);
    if (!found) throw unsupported(`//${pkg}:${name} isn't a crate that can be read`);
    crates.push(await planCrate(repo, projectRoot, pkg, found, testOnly).catch(error => {
      // The crate itself was found, so the reason has to be about building it.
      throw error instanceof UnsupportedCrate ? unsupported(error.message) : error;
    }));
  };
  for (let i = 0; i < crates.length; i++) for (const dependency of crates[i]!.deps) await add(dependency, false);
  for (let i = 0; i < crates.length; i++) for (const dependency of [...crates[i]!.testDeps, ...crates[i]!.deps]) await add(dependency, true);

  // A verdict refuses a program that needs an unproved module. Nothing does that for a library.
  const partial = top.kind === "library"
    ? crates.find(crate => !crate.testOnly && (crate.attributes.get("unproved") as string[] | undefined)?.length) : undefined;
  if (partial) throw new UnsupportedCrate("partial-proof", `//${partial.pkg}:${partial.name} leaves modules unproved`);
  return {
    repo, projectRoot, cratePath: relative(repo, crateDir).split(sep).join("/") || ".", crates,
    axioms: [...new Set((top.attributes.get("axioms") as string[] | undefined) ?? [])].sort(),
  };
}

const isBuildFile = (name: string) =>
  /^(?:BUILD|WORKSPACE|MODULE|REPO)(?:\.bazel|\.bazel\.lock)?$|\.bzl$|^\.bazel/.test(name);

interface Copying {
  repo: string;
  /** How much more may be looked at, and copied. */
  entries: number;
  bytes: number;
  /**
   * A library's proof assumes the contracts in its `extern` blocks, so a false
   * one lets it prove anything. Only a program's verdict makes up for them.
   */
  refuseExtern: boolean;
}

/** Copies plain files, but no build files, and no nested package, which is another crate's. */
async function copyTree(from: string, to: string, copying: Copying, above: readonly string[] = []): Promise<void> {
  const name = basename(from);
  if (name === ".git" || isBuildFile(name)) return;
  const found = await look(copying.repo, from);
  if (!found) return;
  if (above.includes(found.path)) throw unsupported(`${relative(copying.repo, from)} is a link back to a folder it is in`);
  if (--copying.entries < 0) throw unsupported("it is too large to copy");
  if (found.stat.isFile()) {
    if ((copying.bytes -= found.stat.size) < 0) throw unsupported("it is too large to copy");
    if (copying.refuseExtern && /\bextern\b/.test(await readFile(found.path, "latin1"))) {
      throw new UnsupportedCrate("extern-in-library", `${relative(copying.repo, from)} has the word extern`);
    }
    await mkdir(dirname(to), { recursive: true });
    await copyFile(found.path, to);
  } else if (found.stat.isDirectory()) {
    if (await isFile(copying.repo, join(found.path, "BUILD.bazel")) || await isFile(copying.repo, join(found.path, "BUILD"))) return;
    for (const entry of await readdir(found.path)) await copyTree(join(from, entry), join(to, entry), copying, [...above, found.path]);
  }
}

/** The entries of a package that its crates use: Rattle's usual folders, and what its rules name. */
function usedEntries(crates: readonly PlannedCrate[]): string[] | undefined {
  const entries = new Set(crateFolders);
  for (const crate of crates) {
    for (const path of [crate.root, ...fileAttributes.flatMap(name => {
      const value = crate.attributes.get(name);
      return value === undefined ? [] : isGlob(value) ? value.glob : isStrings(value) ? value : [];
    })]) {
      const first = path.split("/")[0]!;
      if (/[*?[]/.test(first)) return undefined;
      entries.add(first);
    }
  }
  return [...entries];
}

function writeRule(crate: PlannedCrate, prefix: string): string {
  const label = (dependency: Dependency) => "toolchain" in dependency
    ? dependency.toolchain
    : `//${[prefix, dependency.pkg].filter(Boolean).join("/")}:${dependency.name}`;
  const attributes: Array<[string, Value]> = [
    ["name", crate.name],
    ...crate.attributes,
    ["root", crate.root],
    ["deps", crate.deps.map(label)],
    ...(crate.testDeps.length ? [["test_deps", crate.testDeps.map(label)] as [string, Value]] : []),
  ];
  const lines = [...new Map(attributes)].map(([name, value]) => `    ${name} = ${toStarlark(value)},`);
  return `${crate.kind === "program" ? "rattle_binary" : "rattle_library"}(\n${lines.join("\n")}\n)\n`;
}

/** Copies the planned crates into the toolchain's workspace, each package under a build file written here. */
export async function stageCrates(plan: CratePlan, bazelWorkspace: string): Promise<StagedCrate> {
  const [top] = plan.crates;
  const parent = join(bazelWorkspace, "hostbuild");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "attest_"));
  const prefix = `hostbuild/${basename(dir)}`;
  const copying: Copying = { repo: plan.repo, entries: maxEntries, bytes: maxBytes, refuseExtern: false };
  const packages = new Map<string, PlannedCrate[]>();
  for (const crate of plan.crates) packages.set(crate.pkg, [...packages.get(crate.pkg) ?? [], crate]);

  try {
    for (const [pkg, crates] of packages) {
      const from = join(plan.projectRoot, pkg);
      const to = join(dir, pkg);
      copying.refuseExtern = top.kind === "library" && crates.some(crate => !crate.testOnly);
      for (const entry of usedEntries(crates) ?? await readdir(from)) await copyTree(join(from, entry), join(to, entry), copying);
      for (const { root } of crates) {
        if (!await stat(join(to, root)).catch(() => undefined)) throw unsupported(`//${pkg} keeps ${root} in another package`);
      }
      await writeFile(join(to, "BUILD.bazel"), [
        "# Written by proof-boundary-bot. Nothing here comes from the project but plain values.",
        'load("//bazel:rules.bzl", "rattle_binary", "rattle_library")\n',
        ...crates.map(crate => writeRule(crate, prefix)),
      ].join("\n"));
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const pkg = [prefix, top.pkg].filter(Boolean).join("/");
  return { dir, label: `//${pkg}:${top.name}`, output: join(bazelWorkspace, "bazel-bin", pkg, top.name) };
}
