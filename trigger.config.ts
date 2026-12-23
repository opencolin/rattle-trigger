import { defineConfig } from "@trigger.dev/sdk";
import { image } from "./src/toolchain.js";

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF || "proj_replace_me",
  dirs: ["./src/trigger"],
  runtime: "node-26",
  maxDuration: 900,
  retries: { enabledInDev: false, default: { maxAttempts: 3 } },
  build: {
    extensions: [{
      name: "rattle-linux-amd64",
      onBuildComplete(context) {
        if (context.target === "dev") return;
        context.addLayer({
          id: "rattle-toolchain",
          image: {
            pkgs: ["bash", "build-essential", "ca-certificates", "curl", "git", "python3", "unzip"],
            instructions: [
              `COPY --from=${image} --chown=node:node /home/ubuntu/rattle /home/ubuntu/rattle`,
              `COPY --from=${image} --chown=node:node /home/ubuntu/.cache /home/ubuntu/.cache`,
              `COPY --from=${image} /usr/local/bin/rattlec /usr/local/bin/rattle-build /usr/local/bin/bazel /usr/local/bin/`,
              "RUN test \"$(uname -m)\" = x86_64 && /usr/local/bin/rattlec help",
            ],
          },
        });
      },
    }],
  },
});
