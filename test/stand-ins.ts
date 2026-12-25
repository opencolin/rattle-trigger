import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Runner } from "../src/lib/proof-boundary-run.js";

/** The smallest header that passes for an x86-64 executable. */
export const elf = Buffer.alloc(64);
elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
elf.writeUInt16LE(2, 16); elf.writeUInt16LE(62, 18); elf.writeUInt16LE(1, 56);

export async function write(root: string, files: Record<string, string>) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
}

export interface Outputs { theorem?: string; program?: Buffer | string; verdict?: Buffer | string }

/** Stands in for Bazel: leaves the given outputs for each label, and keeps a copy of the crate it was given. */
export function bazel(
  outcome: { code?: number | null; timedOut?: boolean; log?: string; leaves?: (label: string) => Outputs } = {},
) {
  const seen = { argv: [] as string[], cwd: "", files: {} as Record<string, string> };
  const execute: Runner = async (argv, cwd) => {
    Object.assign(seen, { argv, cwd });
    for (const label of argv.slice(2)) {
      const id = /^\/\/hostbuild\/(attest_\w+)/.exec(label)?.[1];
      if (id) {
        const staged = join(cwd, "hostbuild", id);
        for (const file of await readdir(staged, { recursive: true, withFileTypes: true })) {
          const full = join(file.parentPath, file.name);
          if (file.isFile()) seen.files[full.slice(staged.length + 1)] = (await readFile(full, "utf8")).replaceAll(id, "ID");
        }
      }
      const output = join(cwd, "bazel-bin", label.slice(2).replace(":", "/"));
      const { theorem, program, verdict } = outcome.leaves?.(label) ?? { theorem: "checked", program: elf, verdict: elf };
      await mkdir(dirname(output), { recursive: true });
      if (theorem !== undefined) await writeFile(`${output}.theorem`, theorem);
      if (program !== undefined) await writeFile(output, program);
      if (verdict !== undefined) await writeFile(`${output}.verdict`, verdict);
    }
    return { code: outcome.code === undefined ? 0 : outcome.code, log: outcome.log ?? "log", timedOut: outcome.timedOut ?? false };
  };
  return { seen, execute };
}
