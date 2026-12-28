import type { ReplayWindow } from "./model";
import { code, table } from "./report";
import type { BuildCounts, SignalComparison } from "./signals";

export interface SignalReportInput {
  readonly window: ReplayWindow;
  readonly oldBuild: string;
  readonly newBuild: string;
  readonly passed: number;
  readonly failed: number;
  readonly recordedMoments: number;
  readonly comparison: SignalComparison;
}

function perBuild(label: string, counts: BuildCounts): [string, number, number] {
  return [label, counts.old, counts.new];
}

export function renderSignalReport(input: SignalReportInput): string {
  const { window, comparison } = input;
  const groups = Object.entries(comparison.groups);
  const sum = groups.reduce((total, [, count]) => total + count, 0);
  const blocks = [
    "# Replay of checkpoint moments",
    "A checkpoint moment opens when a command that failed passes later in the same session. Past Claude Code command results are replayed through an old and a new build of the plugin.",
    "## Input",
    table(
      ["Input", "Value"],
      [
        ["Window", `${window.from} to ${window.to}`],
        ["Old build", code(input.oldBuild)],
        ["New build", code(input.newBuild)],
        ["Passed commands", input.passed],
        ["Failed commands", input.failed],
        ["Moments the store recorded in the window", input.recordedMoments],
      ],
    ),
    "The recorded moments show how close the replay comes to the past. They come from the builds installed at that time.",
    "## What happened to the moments of the old build",
    table(
      ["Group", "Moments"],
      [
        ...groups,
        ["Sum, all moments of the old build", sum],
        ["Moments only the new build opens", comparison.onlyNew],
      ],
    ),
    "Each old moment counts once, in the first group that fits.",
    "## Moments by the failure before them",
    table(
      ["Failure", "Old", "New"],
      [
        ...Object.entries(comparison.classes).map(([name, counts]) => perBuild(name, counts)),
        perBuild("All moments", comparison.moments),
      ],
    ),
    "## Names of failed commands",
    table(
      ["Failed commands", "Old", "New"],
      [
        perBuild("Failures without a command name", comparison.failuresWithoutHead),
        perBuild("Failures named by a shell word", comparison.failuresNamedByShellToken),
      ],
    ),
  ];
  return `${blocks.join("\n\n")}\n`;
}
