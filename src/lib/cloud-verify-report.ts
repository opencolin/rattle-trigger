import type { CheckConclusion, CloudVerifyReceipt } from "./cloud-verify-model.js";

/**
 * BUILD.bazel parsing and GitHub check-run rendering for `cloud-verify`.
 * Everything here is pure except `upsertCheckRun`, which takes fetch.
 */

export interface BuildBazelInfo {
  /** First rattle rule kind found, e.g. "rattle_binary". */
  rule: string | null;
  /** Rule `name` attribute; the crate name is `name` up to the first dot. */
  name: string | null;
  crate: string | null;
  /** Declared `axioms` list; null when the attribute is absent (vs. `[]`). */
  axioms: string[] | null;
  /** `unproved` modules listed by the rule (weakens the proof; surfaced in reports). */
  unproved: string[];
  /** `proved = False` disables proving entirely. */
  provedDisabled: boolean;
}

const KNOWN_RULES = /\b(rattle_binary|rattle_library|rattle_logic|rattle_test)\s*\(/;

function stringList(contents: string, attribute: string): string[] | null {
  const block = new RegExp(`\\b${attribute}\\s*=\\s*\\[([^\\]]*)\\]`).exec(contents);
  if (!block) return null;
  const values = [...block[1]!.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map(m => m[1] ?? m[2]!);
  return values;
}

/**
 * Lightweight Starlark scan — NOT an evaluator. Limitations (documented in
 * docs/cloud-verify.md): reads only the first rattle_* rule, literal string
 * lists, and ignores select(), concatenation, variables and conditionals.
 */
export function parseBuildBazel(contents: string): BuildBazelInfo {
  const ruleMatch = KNOWN_RULES.exec(contents);
  const body = ruleMatch ? contents.slice(ruleMatch.index) : contents;
  const name = /\bname\s*=\s*"([^"\n]+)"/.exec(body)?.[1]
    ?? /\bname\s*=\s*'([^'\n]+)'/.exec(body)?.[1]
    ?? null;
  return {
    rule: ruleMatch?.[1] ?? null,
    name,
    crate: name ? name.split(".")[0]! : null,
    axioms: stringList(body, "axioms"),
    unproved: stringList(body, "unproved") ?? [],
    provedDisabled: /\bproved\s*=\s*False\b/.test(body),
  };
}

const escapeCell = (value: string) => value.replace(/\|/g, "\\|").replace(/\n/g, " ");

export interface CheckSummaryInput {
  receipt: CloudVerifyReceipt;
  conclusion: CheckConclusion;
  bucket?: string;
  installationNotes?: string;
}

/** Markdown for the check-run `output.summary` (GitHub caps it at 65 535 chars). */
export function renderCheckSummary({ receipt, conclusion, bucket, installationNotes }: CheckSummaryInput): string {
  const verdict = receipt.status === "proved" ? "✅ **Proof passed** (real AnTT kernel, x86-64)"
    : receipt.status === "proof-failed" ? "❌ **Proof failed**"
    : "⚠️ **Verification could not run** (infrastructure error)";
  const lines: string[] = [
    `## Rattle cloud proof — ${conclusion}`,
    "",
    verdict,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Repository | \`${escapeCell(receipt.repoUrl)}\` |`,
    `| Ref | \`${escapeCell(receipt.ref)}\`${receipt.headSha ? ` → \`${receipt.headSha.slice(0, 12)}\`` : ""} |`,
    `| Crate | \`${escapeCell(receipt.cratePath)}\` |`,
    `| Builder | \`${receipt.builder ?? "none"}\` |`,
  ];
  if (receipt.elfSha256) lines.push(`| ELF sha256 | \`${receipt.elfSha256}\` |`);
  if (receipt.theoremSha256) lines.push(`| Theorem sha256 | \`${receipt.theoremSha256}\` |`);
  if (receipt.elapsedMs !== undefined) lines.push(`| Proof time | ${(receipt.elapsedMs / 1000).toFixed(1)}s |`);

  lines.push("", "### Axioms declared in `BUILD.bazel`", "");
  if (receipt.axioms === null) {
    lines.push("_No `axioms` attribute could be verified — see limitations in `docs/cloud-verify.md`._");
  } else if (receipt.axioms.length === 0) {
    lines.push("_`axioms = []` — the proof claims no axioms. Conclusion stays neutral per the check policy._");
  } else {
    lines.push("| # | Axiom |", "|---|---|");
    receipt.axioms.forEach((axiom, i) => lines.push(`| ${i + 1} | \`${escapeCell(axiom)}\` |`));
  }
  if (receipt.unproved?.length) {
    lines.push("", `> ⚠️ Rule lists unproved modules: ${receipt.unproved.map(u => `\`${escapeCell(u)}\``).join(", ")}`);
  }
  if (receipt.diagnostic) {
    lines.push("", "### Diagnostic", "", "```", receipt.diagnostic.slice(-2_000), "```");
  }
  if (receipt.artifacts && bucket) {
    lines.push("", "### Artifacts", "");
    lines.push(`- Receipt: \`s3://${bucket}/${receipt.artifacts.receipt}\``);
    lines.push(`- Compiler log: \`s3://${bucket}/${receipt.artifacts.log}\``);
    if (receipt.artifacts.program) lines.push(`- ELF binary: \`s3://${bucket}/${receipt.artifacts.program}\``);
  }
  if (installationNotes) lines.push("", "### Installation notes", "", installationNotes);
  lines.push(
    "",
    `<sub>Toolchain ${receipt.toolchain.image} · run \`${receipt.runId}\` · ` +
    "macOS \`rattle-mac\` does not run AnTT; this check ran the real x86-64 prover.</sub>",
  );
  const summary = lines.join("\n");
  return summary.length > 65_000 ? `${summary.slice(0, 64_900)}\n…truncated…` : summary;
}

export function checkRunTitle(receipt: CloudVerifyReceipt): string {
  if (receipt.status === "proved") {
    return receipt.axioms?.length ? `Proved on x86-64 · ${receipt.axioms.length} axiom(s) declared`
      : "Proved on x86-64 · no axiom list verified";
  }
  if (receipt.status === "proof-failed") return "Proof failed on x86-64";
  return "Cloud verification error";
}

/** Check-run create/update body. `update` omits head_sha, which PATCH cannot change. */
export function checkRunBody(args: {
  receipt: CloudVerifyReceipt;
  conclusion: CheckConclusion;
  summary: string;
  update: boolean;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: "Rattle proof (cloud x86-64)",
    status: "completed",
    conclusion: args.conclusion,
    completed_at: new Date().toISOString(),
    external_id: args.receipt.runId,
    output: { title: checkRunTitle(args.receipt), summary: args.summary },
  };
  if (!args.update && args.receipt.headSha) body.head_sha = args.receipt.headSha;
  return body;
}

/** POST (create) or PATCH (update) a check run. No octokit — plain fetch. */
export async function upsertCheckRun(args: {
  token: string;
  owner: string;
  repo: string;
  checkRunId?: number;
  body: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<{ id: number | null; url: string | null }> {
  const request = args.fetchImpl ?? fetch;
  const url = args.checkRunId
    ? `https://api.github.com/repos/${args.owner}/${args.repo}/check-runs/${args.checkRunId}`
    : `https://api.github.com/repos/${args.owner}/${args.repo}/check-runs`;
  const response = await request(url, {
    method: args.checkRunId ? "PATCH" : "POST",
    headers: {
      "authorization": `Bearer ${args.token}`,
      "accept": "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "rattle-trigger-cloud-verify",
      "content-type": "application/json",
    },
    body: JSON.stringify(args.body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`GitHub check-run ${args.checkRunId ? "update" : "create"} failed: HTTP ${response.status} ${detail}`);
  }
  const json = await response.json() as { id?: number; html_url?: string };
  return { id: json.id ?? null, url: json.html_url ?? null };
}
