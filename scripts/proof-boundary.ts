import { tasks } from "@trigger.dev/sdk";
import { botInputSchema } from "../src/lib/proof-boundary-core.js";
import type { proofBoundaryBot } from "../src/trigger/proof-boundary-bot.js";

// Trigger one proof-boundary attestation locally (needs TRIGGER_SECRET_KEY for
// the target environment). Mirrors scripts/trigger.ts conventions.
//
//   bun scripts/proof-boundary.ts [project_id repo_url [crate_path] [claimed_boundary]]
//
// With no arguments it triggers the sample project below.
const [projectId, repoUrl, cratePath, claimedBoundary] = process.argv.slice(2);
const payload = botInputSchema.parse(
  process.argv.length > 2
    ? {
        project_id: projectId,
        repo_url: repoUrl,
        crate_path: cratePath || undefined,
        claimed_boundary: claimedBoundary || undefined,
      }
    : {
        project_id: "rattle-upstream",
        repo_url: "https://github.com/burkestar/rattle",
        claimed_boundary: "Verified to x86",
      },
);
const handle = await tasks.trigger<typeof proofBoundaryBot>("proof-boundary-bot", payload);
console.log(handle.id);
