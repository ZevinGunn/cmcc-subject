import { test } from "node:test";
import assert from "node:assert/strict";
import { compactPayload } from "../../shared/payload.js";

test("权益参数只清理顶层空值，不改变类型、未知字段或输入对象", () => {
  const nested = Object.freeze({ text: "  " });
  const list = Object.freeze(["", null]);
  const payload = Object.freeze({
    id: "  example ", zero: 0, flag: false, blank: "  ", empty: "", absent: undefined,
    nil: null, nested, list
  });
  const result = compactPayload(payload);
  assert.deepEqual(result, { id: "example", zero: 0, flag: false, nested, list });
  assert.equal(result.nested, nested);
  assert.equal(result.list, list);
  assert.deepEqual(compactPayload(), {});
  assert.throws(() => compactPayload(null), TypeError);
});
