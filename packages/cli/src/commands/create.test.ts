import assert from "node:assert/strict";
import test from "node:test";

import { hookTemplate, validateHookScaffoldInput } from "./create.js";

test("hook scaffold creates a valid SDK registry descriptor", () => {
  const source = hookTemplate("RiskGuard", "BeforeBorrow");
  assert.match(source, /import \{ flagsFrom, type HookSpec \} from "@agent-hooks\/sdk"/);
  assert.match(source, /export const riskGuard: HookSpec/);
  assert.match(source, /flags: flagsFrom\(\["BeforeBorrow"\]\)/);
  assert.doesNotMatch(source, /HookContext|HookDecision|TODO:|simulate --hook/);
});

test("hook scaffold rejects path traversal and source injection inputs", () => {
  assert.throws(() => validateHookScaffoldInput("../escape", "BeforeBorrow"), /PascalCase/);
  assert.throws(() => validateHookScaffoldInput("SafeHook", 'BeforeBorrow"]); unsafe(); //'), /Unsupported lifecycle/);
});
