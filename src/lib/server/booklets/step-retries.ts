import "server-only";
import type { ClientSession, Db } from "mongodb";
import { baseSettingsSchema } from "../../contracts/settings";
import { bootstrapSettings } from "../settings";
import { fingerprint } from "../foundation/canonical";
import type { WorkV2 } from "./documents-v2";
import { breakerOpen, writeStepRecord } from "./step-limits";

/** Why the exchange does not dispatch a stopped step's retry now (#64, D19). */
export const RETRIES_ON_HOLD =
  "Several steps are taking too long right now, so the retry of a stopped step waits. Continue the booklet again in a little while.";

/**
 * Before the exchange dispatches registered work: whether it retries a step the
 * worker stopped at its limit. While the breaker is open (`runs.stopBreakerPerHour`
 * stopped steps in the last hour) the retry is held; otherwise the exchange writes a
 * `booklet-step-retried` record after its commit. First attempts are not affected.
 */
export async function stoppedRetry(
  db: Db,
  bound: Db,
  ownerId: string,
  productionId: string,
  callId: string,
  session: ClientSession,
  now = new Date(),
): Promise<
  { hold: string } | { hold?: undefined; record: () => Promise<void> } | null
> {
  const work = bound.collection<WorkV2>("bookletWork");
  const row = await work.findOne(
    { ownerId, productionId, callId },
    { session, projection: { retryOf: 1 } },
  );
  if (!row?.retryOf) return null;
  const previous = await work.findOne(
    { ownerId, productionId, callId: row.retryOf },
    { session, projection: { callId: 1, stop: 1 } },
  );
  const stop = previous?.stop;
  if (!stop) return null;
  const settings = await bound
    .collection<{ _id: string; settings: unknown }>("baseSettings")
    .findOne({ _id: "base" }, { session });
  const limits = baseSettingsSchema.parse(
    settings?.settings ?? bootstrapSettings(),
  ).runs;
  if (await breakerOpen(db, limits, now)) return { hold: RETRIES_ON_HOLD };
  return {
    record: () =>
      writeStepRecord(
        db,
        "booklet-step-retried",
        {
          productionId,
          callId: row.retryOf!,
          newCallId: callId,
          secondsSinceStop: Math.max(
            0,
            Math.round((now.getTime() - stop.stoppedAt.getTime()) / 1000),
          ),
          firstEndKnown: !!stop.end && stop.end.outcome !== "running",
        },
        fingerprint([callId, "retried"]),
      ),
  };
}
