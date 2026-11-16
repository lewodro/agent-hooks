import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey, type Connection, type Logs } from "@solana/web3.js";

import { SolanaLogSource } from "./index.js";

test("Solana log source reports durable observation failures through onError", async () => {
  let deliverLogs: ((logs: Logs) => void) | undefined;
  let transactionOptions: Parameters<Connection["getTransaction"]>[1] | undefined;
  const observedErrors: Array<{ error: unknown; signature: string }> = [];
  let resolveError!: (value: { error: unknown; signature: string }) => void;
  const errorReceived = new Promise<{ error: unknown; signature: string }>((resolve) => { resolveError = resolve; });
  const connection = {
    onLogs: (_programId: PublicKey, callback: (logs: Logs) => void) => {
      deliverLogs = callback;
      return 17;
    },
    getTransaction: async (_signature: string, options: Parameters<Connection["getTransaction"]>[1]) => {
      transactionOptions = options;
      return { slot: 42, blockTime: 1_700_000_000 };
    },
    removeOnLogsListener: async () => undefined,
  } as unknown as Connection;
  const source = new SolanaLogSource({
    connection,
    programId: PublicKey.default,
    onObservation: async () => { throw new Error("postgres unavailable"); },
    onError: async (error, signature) => {
      observedErrors.push({ error, signature });
      resolveError({ error, signature });
    },
  });

  await source.start();
  deliverLogs?.({ signature: "sig-persist-failure", err: null, logs: [] } as Logs);
  const result = await errorReceived;
  assert.equal(result.signature, "sig-persist-failure");
  assert.match(String(result.error), /postgres unavailable/);
  assert.equal(observedErrors.length, 1);
  assert.equal(transactionOptions?.maxSupportedTransactionVersion, 1);
  await source.stop();
});
