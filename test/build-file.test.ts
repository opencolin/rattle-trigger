import { expect, test } from "bun:test";
import { readCrates, toStarlark } from "../src/lib/build-file.js";

test("reads crates from plain values, wherever the file puts them", () => {
  const crates = readCrates(`"""A docstring with rattle_binary(name = "not_me")."""
load("@rattle//bazel:rules.bzl", "rattle_binary", lib = "rattle_library")

COMMON = ["@rattle//library/std"]  # rattle_binary(name = "nor_me")

lib(
    name = "codec",
    srcs = glob(["src/**"], exclude = ['src/old/**'], allow_empty = True),
    crate_env = {"VERSION": "1.0"},
    deps = COMMON + [
        "//till",
        ":bytes",
    ],
)
rattle_binary(name = r"app", o3 = True, table_space = 0x10, fuel = -1, root = None); exports_files(["x"])
`)!;
  expect(crates.map(crate => [crate.kind, crate.name, crate.unreadable])).toEqual([["library", "codec", []], ["program", "app", []]]);
  expect(Object.fromEntries(crates[0]!.attributes)).toEqual({
    name: "codec", srcs: { glob: ["src/**"], exclude: ["src/old/**"] }, crate_env: { dict: [["VERSION", "1.0"]] },
    deps: ["@rattle//library/std", "//till", ":bytes"],
  });
  expect(Object.fromEntries(crates[1]!.attributes)).toEqual({ name: "app", o3: true, table_space: 16, fuel: -1, root: null });
});

test("says what it can't read instead of guessing", () => {
  const [crate] = readCrates(`
SRCS = ["src/" + name for name in ["a", "b"]]
rattle_library(
    name = "x",
    srcs = SRCS,
    deps = select({"//conditions:default": ["//y"]}),
    visibility = ["//visibility:public"],
    **SETTINGS
)`)!;
  expect(crate!.unreadable).toEqual(["srcs", "deps", "an argument without a name"]);
  expect(crate!.attributes.get("visibility")).toEqual(["//visibility:public"]);
  // A name that is changed after it is set has a value we don't know.
  for (const change of ['F += ["fast"]', 'F.append("fast")', '[F.append(it) for it in ["fast"]]', 'F = [it for it in F]']) {
    expect(readCrates(`F = []\n${change}\nrattle_library(name = "x", crate_features = F)`)![0]!.unreadable).toEqual(["crate_features"]);
  }
  // A symbol loaded under one of our names isn't our rule.
  expect(readCrates('load(":x.bzl", rattle_binary = "something_else")\nrattle_binary(name = "x")')).toEqual([]);
  // A name made by code can't be referred to, and neither can one in a loop.
  expect(readCrates('rattle_library(name = "x" * 2)\n[rattle_library(name = n) for n in ["a"]]')).toEqual([]);
  for (const broken of ['rattle_binary(name = "x"', "x = )", 'rattle_binary(name = "x")\n`', '"""open']) {
    expect(readCrates(broken)).toBeUndefined();
  }
});

test("reads glob() by position and by name", () => {
  const glob = (text: string) => { const [crate] = readCrates(`rattle_library(name = "x", srcs = glob(${text}))`)!; return crate!.attributes.get("srcs"); };
  for (const text of ['["src/**"], ["src/old/**"]', 'exclude = ["src/old/**"], include = ["src/**"]', '["src/**"], exclude = ["src/old/**"], allow_empty = True']) {
    expect(glob(text)).toEqual({ glob: ["src/**"], exclude: ["src/old/**"] });
  }
  expect(glob('["src/**"]')).toEqual({ glob: ["src/**"], exclude: [] });
  for (const text of ['["a"], ["b"], 1', '["a"], exclude_directories = 0', "", "[1]", 'NAMES']) expect(glob(text)).toBeUndefined();
});

test("a value written back is one value, whatever is in it", () => {
  const nasty = 'x"\n)\nload("//:evil.bzl", "y")\\\t\x07\r';
  for (const value of [nasty, [nasty, "b"], { dict: [[nasty, nasty]] as [string, string][] }, true, null, -3]) {
    const [crate] = readCrates(`rattle_binary(name = "x", v = ${toStarlark(value)})`)!;
    expect(crate!.attributes.get("v")).toEqual(value);
    expect(crate!.unreadable).toEqual([]);
  }
  // Bazel refuses the \\u and \\b that JSON would write.
  expect(toStarlark('"\n\b7')).toBe('"\\"\\012\\0107"');
  expect(toStarlark({ glob: ["a/**"], exclude: [] })).toBe('glob(["a/**"], exclude = [], allow_empty = True)');
});
