import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fixture, sha256 } from "../src/model.js";
import { createCompiler, isX86Executable } from "../src/toolchain.js";

function elf() {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt16LE(1, 56);
  return bytes;
}

test("requires a proved build with a theorem and matching x86-64 verdict", async () => {
  const bazelWorkspace = await mkdtemp(join(tmpdir(), "mock-rattle-bazel-"));
  const binary = elf();
  try {
    const compile = createCompiler({
      bazelWorkspace,
      async execute(argv, root) {
        const name = basename(root);
        expect(argv).toEqual(["/usr/local/bin/rattlec", "build", "--proved", "-o", join(root, "out"), join(root, "src/main.rt")]);
        expect(await readFile(join(root, "src/main.rt"), "utf8")).toContain("ensures { specs.Accept a b result }");
        expect(await readFile(join(root, "specs/Lib.antt"), "utf8")).toContain(fixture.predicate);
        const bazel = join(bazelWorkspace, "bazel-bin", "hostbuild", name);
        await mkdir(bazel, { recursive: true });
        await Promise.all([
          writeFile(join(root, "out", name), binary),
          writeFile(join(bazel, `${name}.verdict`), binary),
          writeFile(join(bazel, `${name}.theorem`), "checked theorem"),
        ]);
        return { code: 0, log: "proved", timedOut: false };
      },
    });
    expect(await compile(fixture)).toMatchObject({ status: "proved", proof: { binarySha256: sha256(binary) } });
  } finally {
    await rm(bazelWorkspace, { recursive: true, force: true });
  }
});

test("proof diagnostics are not successes and timeouts are infrastructure errors", async () => {
  const error = createCompiler({ execute: async () => ({ code: 1, log: "proof failed", timedOut: false }) });
  const timeout = createCompiler({ execute: async () => ({ code: null, log: "", timedOut: true }) });
  expect(await error(fixture)).toEqual({ status: "failed", diagnostic: "proof failed" });
  await expect(timeout(fixture)).rejects.toThrow("proof deadline");
});

test("rejects an ARM executable, truncated file and non-executable ELF", () => {
  const wrongMachine = elf();
  wrongMachine.writeUInt16LE(183, 18);
  expect(isX86Executable(wrongMachine)).toBeFalse();
  expect(isX86Executable(elf().subarray(0, 60))).toBeFalse();
  const notExecutable = elf();
  notExecutable.writeUInt16LE(1, 16);
  expect(isX86Executable(notExecutable)).toBeFalse();
});
