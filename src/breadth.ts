import { createHash } from "node:crypto";
import { ANCHOR_MAX_CHARS } from "./authoring";
import { redact } from "./redact";

export const CALL_DIGESTS_MAX = 200;
const DIGEST_HEX_CHARS = 12;
const WORD_SEPARATOR = " ";
const FLAG_MARK = "-";

export function anchorDigest(anchor: string): string {
  return createHash("sha256").update(anchor).digest("hex").slice(0, DIGEST_HEX_CHARS);
}

function hasWordAfterFlag(anchor: string): boolean {
  return anchor
    .split(WORD_SEPARATOR)
    .slice(0, -1)
    .some((word) => word.startsWith(FLAG_MARK));
}

function isCounted(anchor: string): boolean {
  return (
    anchor.length <= ANCHOR_MAX_CHARS && !hasWordAfterFlag(anchor) && redact(anchor).text === anchor
  );
}

export function callDigests(anchors: readonly string[]): readonly string[] {
  return anchors.filter(isCounted).slice(-CALL_DIGESTS_MAX).map(anchorDigest);
}
