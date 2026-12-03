export const STORED_ANCHOR_LIST = "CASE WHEN json_valid(m.anchors) THEN m.anchors ELSE '[]' END";

export const WITHOUT_ANCHORS = `json_array_length(${STORED_ANCHOR_LIST}) = 0`;
