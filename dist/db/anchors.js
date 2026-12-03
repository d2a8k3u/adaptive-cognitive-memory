"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WITHOUT_ANCHORS = exports.STORED_ANCHOR_LIST = void 0;
exports.STORED_ANCHOR_LIST = "CASE WHEN json_valid(m.anchors) THEN m.anchors ELSE '[]' END";
exports.WITHOUT_ANCHORS = `json_array_length(${exports.STORED_ANCHOR_LIST}) = 0`;
