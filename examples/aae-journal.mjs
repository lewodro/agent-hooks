// Optional persistent receipt journal for the single-consumer fixture.
import { Hexagon } from "hexagon-agent-sdk";

export async function openJournal(batch) {
  const client = await Hexagon.local();
  const run = await client.track("aae-outbox", batch);
  return {
    id: run.id,
    async read() {
      const outcomes = new Map();
      const head = await client.externalRun(run.id);
      let cursor = "0";
      while (BigInt(cursor) < BigInt(head.last_id)) {
        const { events } = await client.externalEvents(run.id, cursor);
        if (!events.length || BigInt(events.at(-1).id) <= BigInt(cursor)) {
          throw new Error("Incomplete delivery history");
        }
        for (const { type, data } of events) {
          if (type === "aae.delivery") outcomes.set(data.delivery, data.state);
        }
        cursor = events.at(-1).id;
      }
      return outcomes;
    },
    async write(delivery, state, attempts) {
      await run.emit(delivery, "aae.delivery", { delivery, state, attempts });
    },
    finish: (result) => run.finish("completed", result),
  };
}
