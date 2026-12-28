import { join } from "node:path";
import { it } from "vitest";
import { RESULTS_DIR } from "../provenance";
import { replayConfig } from "./config";
import { runSignalReplay } from "./signals";

it("replays past command results through both builds", async () => {
  await runSignalReplay(replayConfig(process.env), join(RESULTS_DIR, "replay"));
});
