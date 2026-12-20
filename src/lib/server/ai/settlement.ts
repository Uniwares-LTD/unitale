import "server-only";
import { MongoError, type Db } from "mongodb";
import { domains, jobTarget } from "../domains";
import { attachResult } from "../runs/media";
import type { AiWorkerDependencies } from "./worker";

/**
 * The worker's dependencies at a Run's end (#64, K8): materializing the result, then the
 * Run's domain hooks. `hook` is replaceable for tests; the AI worker script uses the
 * default. A domain's `settling` hook runs inside the settlement transaction: its own
 * (non-database) failure never fails or rolls back the settlement, while a database error
 * still aborts the transaction as it must.
 */
export function settlementDependencies(
  db: Db,
  hook: (job: Parameters<typeof jobTarget>[0]) =>
    | {
        settling?: (
          db: Db,
          job: never,
          result: never,
          session: never,
        ) => Promise<void>;
        settled?: (db: Db, job: never) => Promise<void>;
      }
    | undefined = (job) => {
    const target = jobTarget(job);
    return target ? domains.get(target.adapter, target.version) : undefined;
  },
): Pick<AiWorkerDependencies, "materialize" | "settled"> {
  return {
    materialize: async (job, result, session) => {
      await attachResult(db, job, session);
      try {
        await hook(job)?.settling?.(
          db,
          job as never,
          result as never,
          session as never,
        );
      } catch (error) {
        if (error instanceof MongoError) throw error;
        console.warn('{"event":"settling-hook-failed","severity":"warn"}');
      }
    },
    settled: async (job) => {
      await hook(job)?.settled?.(db, job as never);
    },
  };
}
