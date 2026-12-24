import { tasks } from "@trigger.dev/sdk";
import { filesFor, fixture } from "../src/model.js";
import type { proofSearch } from "../src/trigger/proof-search.js";

// Triggers the parallel proof-branch search against the bundled midpoint
// fixture. Requires the Trigger env's server-side TRIGGER_SECRET_KEY locally.
const files = filesFor(fixture);
const handle = await tasks.trigger<typeof proofSearch>("proof-search", {
  crate: "fixture-search",
  src: files.source,
  specs: files.spec,
  fn_name: "midpoint",
  spec_source: files.spec,
});
console.log(handle.id);
