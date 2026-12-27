import { join } from "node:path";
import { it } from "vitest";
import { RESULTS_DIR } from "../provenance";
import { replayConfig } from "./config";
import { runReplay } from "./replay";

it("replays past recall through both builds", async () => {
  await runReplay(replayConfig(process.env), join(RESULTS_DIR, "replay"));
});
