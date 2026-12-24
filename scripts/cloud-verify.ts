import { tasks } from "@trigger.dev/sdk";
import { cloudVerifyInputSchema } from "../src/lib/cloud-verify-model.js";
import type { cloudVerify } from "../src/trigger/cloud-verify.js";

// Usage: bun scripts/cloud-verify.ts [repo_url] [ref] [crate_path] [check_run_id]
// With no args, triggers the sample payload below. Needs TRIGGER_SECRET_KEY.
const [repoUrl, ref, cratePath, checkRunId] = process.argv.slice(2);
const payload = cloudVerifyInputSchema.parse({
  repo_url: repoUrl ?? "https://github.com/anthropics/rattle",
  ref: ref ?? "main",
  crate_path: cratePath ?? "rattle/tests/e2e/hello_world",
  github: checkRunId ? { check_run_id: Number(checkRunId) } : undefined,
});
console.log(JSON.stringify(payload, null, 2));
const handle = await tasks.trigger<typeof cloudVerify>("cloud-verify", payload);
console.log(handle.id);
