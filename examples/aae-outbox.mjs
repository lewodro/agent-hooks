import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import fixture from "./aae-economy-event.json" with { type: "json" };
import { createAaeWebhookDispatcher, parseAaeEconomyEvent } from "../packages/trigger-hooks/dist/aae.js";

// Read a small, immutable batch in enqueue order. One consumer owns this batch.
export async function drain(records, url, journal, wait = sleep) {
  const dispatcher = createAaeWebhookDispatcher({
    url,
    async fetch(target, init) {
      const response = await fetch(target, { ...init, signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      return response;
    },
  });
  const outcomes = await journal.read();
  for (const record of records) {
    const event = parseAaeEconomyEvent(record);
    const id = `aae:${event.match_id}:${event.seq}`;
    if (outcomes.get(id) === "accepted") continue;
    if (outcomes.get(id) === "parked") return id;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await dispatcher.wake(event);
      } catch {
        if (attempt < 3) {
          await wait(100 * 2 ** (attempt - 1));
          continue;
        }
        // A missing ACK can mean the receiver already acted. Stop the batch for review.
        await journal.write(id, "parked", attempt);
        return id;
      }
      // A failed checkpoint must not trigger another send in this loop.
      await journal.write(id, "accepted", attempt);
      outcomes.set(id, "accepted");
      break;
    }
  }
  return null;
}

export function memoryJournal() {
  const outcomes = new Map();
  return {
    read: () => new Map(outcomes),
    write: (id, state) => outcomes.set(id, state),
  };
}

export async function demo(journal) {
  const accepted = new Set();
  let requests = 0;
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { delivery_id: id, event } = JSON.parse(body);
    requests++;
    if (!accepted.has(id)) {
      accepted.add(id);
      console.log("accepted", id, event.projection.payment_mode);
      // Simulate losing the reply after recording the notification.
      res.destroy();
      return;
    }
    res.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    const url = `http://127.0.0.1:${receiver.address().port}/wake`;
    for (let pass = 0; pass < 2; pass++) {
      const parked = await drain([fixture], url, journal);
      if (parked) throw new Error(`Review delivery ${parked}`);
    }
    return { requests, accepted: accepted.size };
  } finally {
    receiver.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let journal = memoryJournal();
  if (process.argv.includes("--hexagon")) {
    const { openJournal } = await import("./aae-journal.mjs");
    const batch = randomUUID();
    journal = await openJournal(batch);
    console.log({ batch, run: journal.id });
  }
  const result = await demo(journal);
  await journal.finish?.(result);
  console.log(result);
}
