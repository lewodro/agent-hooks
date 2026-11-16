import assert from "node:assert/strict";
import test from "node:test";

import { decodeLosslessJson, encodeLosslessJson } from "./lossless-json.js";

test("lossless JSON canonicalizes object keys and restores exact bigints", () => {
  const left = encodeLosslessJson({ z: 1, slot: (1n << 53n) + 3n });
  const right = encodeLosslessJson({ slot: (1n << 53n) + 3n, z: 1 });
  assert.equal(left, right);
  assert.deepEqual(decodeLosslessJson(left), { slot: (1n << 53n) + 3n, z: 1 });
});

test("lossless JSON rejects negative bigint tags and values", () => {
  assert.throws(() => encodeLosslessJson({ amount: -1n }), /unsigned bigint/);
  assert.throws(() => decodeLosslessJson({ amount: { $agentHooksBigInt: "-1" } }), /invalid bigint/);
});
