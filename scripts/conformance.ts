import { tasks } from "@trigger.dev/sdk";
import type { conformanceNightly } from "../src/trigger/conformance-nightly.js";

// Manually trigger the scheduled differential-fuzz parent with a small seed
// count. Scheduled payloads have a fixed shape, so the count rides in
// externalId as "manual:seedCount=N" (parsed by the task; also overridable
// via RATTLE_CONFORMANCE_SEED_COUNT on the worker).
const arg = process.argv[2];
const seedCount = arg === undefined ? 5 : Number.parseInt(arg, 10);
if (process.argv.length > 3 || !Number.isInteger(seedCount) || seedCount < 1 || seedCount > 500) {
  throw new Error("Usage: bun scripts/conformance.ts [seedCount 1-500]");
}
const handle = await tasks.trigger<typeof conformanceNightly>("conformance-nightly", {
  scheduleId: "manual",
  type: "IMPERATIVE",
  timestamp: new Date(),
  timezone: "UTC",
  externalId: `manual:seedCount=${seedCount}`,
  upcoming: [],
});
console.log(handle.id);
