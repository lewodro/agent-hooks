import assert from "node:assert/strict";
import test from "node:test";

import type { WakeRequest } from "./index.js";
import { PostgresWakeQueue } from "./postgres-queue.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";

test("PostgreSQL wake queue persists bigint observations and verifies duplicate content", async () => {
  const calls: Array<{ sql: string; parameters: unknown[] }> = [];
  let inserted = true;
  let storedHash = "";
  const db: TriggerPostgreSqlExecutor = {
    query: async (sql, parameters = []) => {
      calls.push({ sql, parameters });
      if (sql.includes("INSERT INTO agent_hook_wake_queue")) {
        if (inserted) {
          storedHash = String(parameters[2]);
          return { rows: [{ dedupe_key: parameters[0] }] };
        }
        return { rows: [] };
      }
      if (sql.includes("SELECT payload_hash")) return { rows: [{ payload_hash: storedHash }] };
      return { rows: [] };
    },
  };
  const queue = new PostgresWakeQueue(db, { now: () => new Date("2026-11-16T12:00:00.000Z") });
  const request = wakeRequest();

  await queue.wake(request);
  const payload = String(calls[0]?.parameters[3]);
  assert.match(payload, /"\$agentHooksBigInt":"9007199254741003"/);
  inserted = false;
  await queue.wake(structuredClone(request));
  assert.equal(calls.length, 3, "same content under the same key is an idempotent retry");

  await assert.rejects(queue.wake({ ...request, trigger: { ...request.trigger, id: "different-trigger" } }),
    /different content/);
  await assert.rejects(queue.wake({ ...request, dedupeKey: "bad\0key" }), /dedupe key/);
});

test("wake queue leases batches and fences acknowledgements and retries by token", async () => {
  const request = wakeRequest();
  const row = {
    dedupe_key: request.dedupeKey,
    payload: JSON.parse(encodeForTest(request)),
    attempt_count: 2,
  };
  const calls: string[] = [];
  const db: TriggerPostgreSqlExecutor = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes("WITH ready")) return { rows: [row] };
      if (sql.includes("RETURNING dedupe_key")) return { rows: [{ dedupe_key: request.dedupeKey }] };
      return { rows: [] };
    },
  };
  const queue = new PostgresWakeQueue(db);
  const [job] = await queue.claimBatch(5);
  assert.ok(job);
  assert.equal(job.observation.slot, 9_007_199_254_741_003n);
  assert.equal(job.attempt, 2);
  assert.equal(await queue.acknowledge(job.dedupeKey, job.leaseToken), true);
  assert.equal(await queue.retry(job.dedupeKey, job.leaseToken, new Error("late worker")), true);
  assert.match(calls[0] ?? "", /FOR UPDATE SKIP LOCKED/);
  await assert.rejects(queue.claimBatch(101), /batch size/);
  await assert.rejects(queue.retry(job.dedupeKey, job.leaseToken, "error", 86_400_001), /retry delay/);
});

function wakeRequest(): WakeRequest {
  return {
    trigger: { id: "liquidation-watch", predicate: { eventKinds: ["beforeLiquidate"] } },
    observation: {
      chain: "solana",
      source: "rpc-logs",
      sourceId: "listener-a",
      signature: "sig-1",
      slot: 9_007_199_254_741_003n,
      blockTime: null,
      programId: "program-id",
      sourceVerified: true,
      receivedAt: "2026-11-16T12:00:00.000Z",
    },
    dedupeKey: "liquidation-watch:sig-1:listener-a",
  };
}

function encodeForTest(request: WakeRequest): string {
  return JSON.stringify(request, (_key, value: unknown) =>
    typeof value === "bigint" ? { $agentHooksBigInt: value.toString() } : value);
}

