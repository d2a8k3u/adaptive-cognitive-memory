import { defineConfig } from "vitest/config";

const REPLAY_TIMEOUT_MS = 3_600_000;
const OLD_SPACE_MAX_MB = 448;
const SEMI_SPACE_MAX_MB = 8;

export default defineConfig({
  test: {
    pool: "forks",
    poolOptions: {
      forks: {
        execArgv: [
          `--max-old-space-size=${OLD_SPACE_MAX_MB}`,
          `--max-semi-space-size=${SEMI_SPACE_MAX_MB}`,
        ],
      },
    },
    include: ["tests/eval/replay/replay.eval.ts"],
    testTimeout: REPLAY_TIMEOUT_MS,
    hookTimeout: REPLAY_TIMEOUT_MS,
  },
});
