import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";

import type { WakeRequest } from "./index.js";
import { PostgresWakeQueue } from "./postgres-queue.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";

const databaseUrl = process.env.AGENT_HOOKS_TEST_DATABASE_URL;

test("PostgreSQL wake queue is durable across workers and recovers expired leases", { skip: !databaseUrl }, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = `agent_hooks_queue_it_${process.pid}_${Date.now()}`;
  const quotedSchema = `"${schema}"`;
  let poolA: Pool | undefined;
  let poolB: Pool | undefined;

  try {
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    poolA = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    poolB = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    const executor = (pool: Pool): TriggerPostgreSqlExecutor => ({
      query: async (statement, parameters = []) => {
        const result = await pool.query(statement, parameters);
        return { rows: result.rows as Record<string, unknown>[] };
      },
    });
    const queueA = new PostgresWakeQueue(executor(poolA), { leaseMilliseconds: 600 });
    const queueB = new PostgresWakeQueue(executor(poolB), { leaseMilliseconds: 600 });
    await queueA.initialize();

    const request = wakeRequest();
    await queueA.wake(request);
    await queueB.wake(structuredClone(request));
    assert.equal((await poolA.query("SELECT count(*)::int AS count FROM agent_hook_wake_queue")).rows[0]?.count, 1,
      "replayed wake is stored once");
    await assert.rejects(queueB.wake({ ...request, trigger: { ...request.trigger, id: "different-trigger" } }),
      /different content/);

    const claims = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      (index % 2 ? queueA : queueB).claimBatch(1)));
    const firstOwner = claims.flat()[0];
    assert.ok(firstOwner);
    assert.equal(claims.flat().length, 1, "two pools have a single concurrent lease winner");
    assert.equal(firstOwner.observation.slot, request.observation.slot, "large slot is not rounded through JSONB");

    await wait(650);
    assert.equal(await queueA.acknowledge(firstOwner.dedupeKey, firstOwner.leaseToken), false,
      "expired worker cannot acknowledge before another worker reclaims the job");
    const [recovered] = await queueB.claimBatch(1);
    assert.ok(recovered);
    assert.notEqual(recovered.leaseToken, firstOwner.leaseToken);
    assert.equal(await queueA.acknowledge(firstOwner.dedupeKey, firstOwner.leaseToken), false,
      "expired worker cannot acknowledge a recovered job");

    assert.equal(await queueB.retry(recovered.dedupeKey, recovered.leaseToken, new Error("temporary outage"), 100), true);
    assert.equal((await queueA.claimBatch(1)).length, 0, "retry backoff keeps the job unavailable");
    await wait(125);
    const [retried] = await queueA.claimBatch(1);
    assert.ok(retried);
    assert.equal(retried.attempt, 3);
    assert.equal(await queueA.acknowledge(retried.dedupeKey, retried.leaseToken), true);
    assert.equal((await queueB.claimBatch(1)).length, 0, "acknowledged job is not delivered again");
    assert.equal(await queueA.pruneCompleted(new Date(Date.now() + 1_000), 10), 1);
  } finally {
    await poolA?.end();
    await poolB?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await admin.end();
  }
});

function wakeRequest(): WakeRequest {
  return {
    trigger: { id: "liquidation-watch", predicate: { eventKinds: ["beforeLiquidate"] } },
    observation: {
      chain: "solana",
      source: "rpc-logs",
      sourceId: "listener-a",
      signature: "sig-queue-1",
      slot: (1n << 53n) + 11n,
      blockTime: null,
      programId: "program-id",
      sourceVerified: true,
      receivedAt: "2026-11-16T12:00:00.000Z",
    },
    dedupeKey: "liquidation-watch:sig-queue-1:listener-a",
  };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
