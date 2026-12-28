import { describe, expect, it } from "vitest";
import { anchorDigest, CALL_DIGESTS_MAX, callDigests } from "../src/breadth";
import { targetLookup } from "../src/keys";
import { FAKE_SECRETS } from "./fixtures/secrets";

const PROJECT_DIR = "/work/project";

function commandAnchors(command: string): readonly string[] {
  return targetLookup({ kind: "command", toolInput: { command } }, PROJECT_DIR)?.anchors ?? [];
}

function digestsOf(...anchors: readonly string[]): string[] {
  return anchors.map(anchorDigest);
}

describe("anchorDigest", () => {
  it("gives one anchor one digest", () => {
    expect(anchorDigest("git push")).toBe("c32f2b1a66f8");
  });
});

describe("callDigests", () => {
  it("keeps the last 200 of 201 anchors", () => {
    const paths = Array.from({ length: 200 }, (_, index) => `src/file${index}.ts`);

    const digests = callDigests([...paths, "Edit"]);

    expect(CALL_DIGESTS_MAX).toBe(200);
    expect(digests).toHaveLength(200);
    expect(digests).not.toContain(anchorDigest("src/file0.ts"));
    expect(digests.at(-1)).toBe(anchorDigest("Edit"));
  });

  it("never hashes a command form with a word after a flag", () => {
    const anchors = commandAnchors("sshpass -p hunter2 ssh host");

    expect(anchors).toContain("sshpass -p hunter2");
    expect(callDigests(anchors)).toEqual(digestsOf("sshpass -p", "sshpass"));
  });

  it("keeps a flag at the end", () => {
    expect(callDigests(["python3 -c"])).toEqual(digestsOf("python3 -c"));
  });

  it("keeps a path after a flag", () => {
    expect(callDigests(commandAnchors("tool --config src/x.ts"))).toContain(
      anchorDigest("src/x.ts"),
    );
  });

  it("leaves out a form the redaction changes", () => {
    const anchors = commandAnchors(`deploy ${FAKE_SECRETS.githubClassicLowercase}`);

    expect(anchors).toHaveLength(2);
    expect(callDigests(anchors)).toEqual(digestsOf("deploy"));
  });

  it("leaves out an anchor longer than a memory can store", () => {
    const longestStorable = "a".repeat(200);

    expect(callDigests([`${longestStorable}a`, longestStorable])).toEqual(
      digestsOf(longestStorable),
    );
  });
});
