import { defineConfig } from "@trigger.dev/sdk";
import { image } from "./src/toolchain.js";

// go-containerregistry v0.22.1. `crane export` streams the files of an image as a tar.
const crane =
  "gcr.io/go-containerregistry/crane@sha256:1f968817b95790bed063f71175aa6b8ff879fa17064020415f3e18bb6e6a36e1";
const toolchain = [
  "home/ubuntu/rattle",
  "home/ubuntu/.cache",
  "usr/local/bin/bazel",
  "usr/local/bin/rattle-build",
  "usr/local/bin/rattlec",
];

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
        // The CLI reads this when it builds the image. Without it, every file's timestamp is
        // rewritten, which stores the toolchain's layer a second time: 17.5 GB instead of 14.6.
        process.env.TRIGGER_BUILD_SKIP_REWRITE_TIMESTAMP = "1";
        context.addLayer({
          id: "rattle-toolchain",
          image: {
            pkgs: ["bash", "build-essential", "ca-certificates", "curl", "git", "python3", "unzip"],
            instructions: [
              // Not COPY --from: it unpacks the whole toolchain image, then copies the same 10 GB
              // out of it, and that fills the disk of Trigger.dev's hosted builder. This writes
              // each file once, and starts again if the download breaks off. The files belong to
              // uid 1000, which is the worker's `node` user.
              `RUN --mount=type=bind,from=${crane},source=/ko-app/crane,target=/crane bash -o pipefail -c '` +
                `for try in 1 2 3; do /crane export --platform linux/amd64 ${image} - | ` +
                `tar -x -C / --delay-directory-restore ${toolchain.join(" ")} && exit; done; exit 1'`,
              "RUN test \"$(uname -m)\" = x86_64 && /usr/local/bin/rattlec help",
            ],
          },
        });
      },
    }],
  },
});
