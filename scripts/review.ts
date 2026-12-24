import { runs, wait } from "@trigger.dev/sdk";
import { z } from "zod";
import { approvalSchema, digestSchema, proofSchema, runIdSchema, sha256 } from "../src/model.js";

const [command, rawRunId, decision, reviewDigest, reviewer, ...extra] = process.argv.slice(2);
if (extra.length || (command === "show" && decision !== undefined) ||
  (command !== "show" && command !== "decide")) {
  throw new Error("Usage: bun run demo:review show <run-id> | decide <run-id> <approve|reject> <digest> <reviewer>");
}
const run = await runs.retrieve(runIdSchema.parse(rawRunId));
if (run.taskIdentifier !== "verify-rattle") throw new Error("Not a verify-rattle run");
const reviewSchema = z.strictObject({
  brief: z.string(),
  candidateId: digestSchema,
  files: z.strictObject({ source: z.string(), spec: z.string(), proof: z.string() }),
  proof: proofSchema,
  spec_diff: z.string(),
  contract_source: z.string(),
  axiom_list: z.array(z.string()),
  open_goal_holes: z.array(z.string()),
  elf_sha256: digestSchema,
  candidate_diff: z.string(),
  digest: digestSchema,
  tokenId: z.string().min(1),
});

if (command === "show") {
  const parsed = reviewSchema.safeParse(run.metadata?.review);
  if (!parsed.success) {
    console.log(JSON.stringify({ status: run.status, phase: run.metadata?.phase }, null, 2));
  } else {
    const { tokenId: _, ...review } = parsed.data;
    console.log(JSON.stringify({ status: run.status, phase: run.metadata?.phase, ...review }, null, 2));
  }
} else {
  if (run.metadata?.phase !== "waiting-for-review") throw new Error("This run is not waiting for review");
  const { tokenId, digest, ...packet } = reviewSchema.parse(run.metadata.review);
  const approval = approvalSchema.parse({ decision, reviewDigest, reviewer });
  if (reviewDigest !== digest || sha256(JSON.stringify(packet)) !== digest) {
    throw new Error("Review digest does not match the waiting review packet");
  }
  await wait.completeToken(tokenId, approval);
  console.log(`${decision} recorded for ${run.id}`);
}
