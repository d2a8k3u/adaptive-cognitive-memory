"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CALL_DIGESTS_MAX = void 0;
exports.anchorDigest = anchorDigest;
exports.callDigests = callDigests;
const node_crypto_1 = require("node:crypto");
const authoring_1 = require("./authoring");
const redact_1 = require("./redact");
exports.CALL_DIGESTS_MAX = 200;
const DIGEST_HEX_CHARS = 12;
const WORD_SEPARATOR = " ";
const FLAG_MARK = "-";
function anchorDigest(anchor) {
    return (0, node_crypto_1.createHash)("sha256").update(anchor).digest("hex").slice(0, DIGEST_HEX_CHARS);
}
function hasWordAfterFlag(anchor) {
    return anchor
        .split(WORD_SEPARATOR)
        .slice(0, -1)
        .some((word) => word.startsWith(FLAG_MARK));
}
function isCounted(anchor) {
    return (anchor.length <= authoring_1.ANCHOR_MAX_CHARS && !hasWordAfterFlag(anchor) && (0, redact_1.redact)(anchor).text === anchor);
}
function callDigests(anchors) {
    return anchors.filter(isCounted).slice(-exports.CALL_DIGESTS_MAX).map(anchorDigest);
}
