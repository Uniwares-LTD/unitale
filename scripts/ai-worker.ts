import { reconcileExtensions } from "../src/lib/server/extensions";
import { serverExtensions } from "../src/project/server";
import { domains, jobTarget } from "../src/lib/server/domains";
import { loadEnvConfig } from "@next/env";
import { MongoClient } from "mongodb";
import { setTimeout as delay } from "node:timers/promises";
import { parseConfig } from "../src/lib/config/schema";
import { parseDatabaseConfig } from "../src/lib/config/database";
import { parseAssetConfig } from "../src/lib/config/assets";
import { requiredModuleConfigurations } from "../src/lib/project";
import { readSettings } from "../src/lib/server/settings";
import { providerForRun, tracingForRun } from "../src/lib/server/runs/provider";
import { prepareRunInputs } from "../src/lib/server/runs/service";
import { prepareResult } from "../src/lib/server/runs/media";
import { settlementDependencies } from "../src/lib/server/ai/settlement";
import { parseResult } from "../src/lib/contracts/runs";
import {
  processOneAiJob,
  type AiWorkerDependencies,
} from "../src/lib/server/ai/worker";
import { createJobWake, runJobSlots } from "../src/lib/server/ai/worker-loop";
import { formSchema } from "../src/lib/server/runs/service";
import type { Db } from "mongodb";
import { authorizeWorkerAccount as authorizeAccount } from "../src/lib/server/worker-authorization";
import { runtimeRecord } from "../src/lib/log-policy";
import { writeRuntimeRecord } from "../src/lib/server/store/runtime";
import { workerHeartbeat } from "../src/lib/server/worker-heartbeat";
import { inspectPrivateContextConfiguration } from "../src/lib/server/runs/capabilities";
import { privateToolPermissions } from "../src/lib/server/mcp/private-tools";

import {
  processOneAutomaticDecision,
  responderAnswer,
} from "../src/lib/server/runs/responder";
import { processOneResultApplication } from "../src/lib/server/domain-results";
import { responsivenessMaintenance } from "../src/lib/server/booklets/responsiveness";
import { stepMaintenance } from "../src/lib/server/booklets/abandoned-calls";
import { storageMaintenance } from "../src/lib/server/booklets/storage-cleanup";
import { erasureMaintenance } from "../src/lib/server/booklets/erasure";
import { autoContinueMaintenance } from "../src/lib/server/booklets/auto-continue";
import { moduleEnabled } from "../src/lib/project";
import type { StepLimits } from "../src/lib/contracts/settings";

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
let stopping = false;
// Aborts open provider streams on shutdown; their jobs' leases are released at once.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopping = true;
    stop.abort();
  });

// Up to three job slots (runs.workerConcurrency), each in a transaction or a stream.
const MAX_SLOTS = 3;

// The step limits as last read by the loop (every 2 s), so a change in
// Administration applies to Runs already going (#64, checkpoint 7).
let stepLimits: StepLimits | null = null;

/** The job's domain extension, or none for a job without a target. */
function hook(job: Parameters<typeof jobTarget>[0]) {
  const target = jobTarget(job);
  return target ? domains.get(target.adapter, target.version) : undefined;
}

function jobDependencies(db: Db): AiWorkerDependencies {
  return {
    provider: (job) => providerForRun(job, db),
    trace: tracingForRun,
    signal: stop.signal,
    resumePaused: async (job) => hook(job)?.resumePaused?.(db, job),
    observeNode: async (job, node, session) =>
      hook(job)?.observeNode?.(db, job, node, session),
    observesNode: (job, node) => {
      const domain = hook(job);
      return !!domain?.observeNode && (domain.observesNode?.(node) ?? true);
    },
    checkSteps: async (job) =>
      (stepLimits && (await hook(job)?.checkSteps?.(db, job, stepLimits))) ??
      false,
    formStored: async (job, id) => {
      await hook(job)?.formStored?.(db, job, id);
    },
    changed: async (job) => {
      await hook(job)?.changed?.(db, job);
    },
    storeForm: async (job, id, form) => {
      await db.collection<{ _id: string }>("runDecisions").updateOne(
        {
          _id: id,
          jobId: job._id,
          status: "pending",
          form: { $exists: false },
        },
        { $set: { form: formSchema.parse(form) } },
      );
    },
    prepareInput: (job) =>
      job.responder ? Promise.resolve(job.inputs) : prepareRunInputs(job, db),
    // Result materialization and the Run's domain hooks at its end (#64, K8).
    ...settlementDependencies(db),
    authorize: authorizeAccount,
    validateOutput: (job, result) => {
      try {
        if (job.responder) responderAnswer(job, result.outputs);
        else parseResult(result.outputs);
        return true;
      } catch {
        return false;
      }
    },
    terminalOutput: async (job, result, progress) => {
      if (result.status === "failed" || result.status === "stopped") {
        if (result.outputs?.result)
          await prepareResult(db, job, result, progress);
        return "failed";
      }
      await prepareResult(db, job, result, progress);
      return parseResult(result.outputs).outcome === "success" &&
        result.status === "succeeded"
        ? "succeeded"
        : "failed";
    },
  };
}

async function record(db: Db, started: number, status: number) {
  const entry = runtimeRecord("ai-maintenance", {
    status,
    durationMs: performance.now() - started,
    requestId: crypto.randomUUID(),
  });
  console.log(JSON.stringify(entry));
  await writeRuntimeRecord(db, entry, 500).catch(() => undefined);
}

// A job that failed since the last heartbeat reports the worker as in error.
let jobFailed = false;

/** One job; logs like a maintenance cycle. Returns whether it did work. */
async function jobCycle(db: Db, deps: AiWorkerDependencies) {
  const started = performance.now();
  try {
    const worked = await processOneAiJob(db, deps);
    if (worked) await record(db, started, 200);
    return worked;
  } catch {
    jobFailed = true;
    if (process.argv.includes("--once")) process.exitCode = 1;
    await record(db, started, 503);
    return false;
  }
}

/** Everything else the worker maintains. Returns whether it did work. */
async function maintenanceCycle(db: Db, recording: boolean) {
  let worked = (await processOneAutomaticDecision(db)) || false;
  worked = (await processOneResultApplication(db)) || worked;
  worked =
    (await reconcileExtensions(serverExtensions, db, new Date())) || worked;
  // Round timings (#64) are advisory: a failure never fails the cycle.
  if (moduleEnabled("booklets"))
    worked =
      (await responsivenessMaintenance(db, new Date(), {
        enabled: recording,
      }).catch(() => {
        console.warn(
          '{"event":"responsiveness-maintenance-failed","severity":"warn"}',
        );
        return false;
      })) || worked;
  // Stopped steps' abandoned calls and warnings (#64, checkpoint 7); advisory too.
  if (moduleEnabled("booklets") && stepLimits)
    worked =
      (await stepMaintenance(db, new Date(), stepLimits).catch(() => {
        console.warn('{"event":"step-maintenance-failed","severity":"warn"}');
        return false;
      })) || worked;
  // Unfinished picture originals older than a day (#64, K4); advisory too.
  if (moduleEnabled("booklets"))
    worked =
      (await storageMaintenance(db, new Date()).catch(() => {
        console.warn(
          '{"event":"storage-maintenance-failed","severity":"warn"}',
        );
        return false;
      })) || worked;
  // Deleted books past their 30 days (#325); advisory too.
  if (moduleEnabled("booklets"))
    worked =
      (await erasureMaintenance(db, new Date()).catch(() => {
        console.warn(
          '{"event":"booklet-erasure-maintenance-failed","severity":"warn"}',
        );
        return false;
      })) || worked;
  // A Run that ended at its step budget and was not continued yet (#64, K8).
  if (moduleEnabled("booklets"))
    worked =
      (await autoContinueMaintenance(db, new Date()).catch(() => {
        console.warn(
          '{"event":"auto-continue-maintenance-failed","severity":"warn"}',
        );
        return false;
      })) || worked;
  return worked;
}

async function main() {
  const mode = process.env.DIFY_MODE ?? "disabled";
  const base = parseConfig(process.env);
  // Refuse to start on a byte-store setting that the app would reject (ADR 0001), for
  // projects whose modules use the store (the condition check-env.ts uses).
  if (
    requiredModuleConfigurations.has("assets") ||
    requiredModuleConfigurations.has("runs")
  )
    parseAssetConfig(process.env);
  const databaseConfig = parseDatabaseConfig(
    process.env,
    base.server.environment,
  );
  // Refuse the Mongo byte store outside local work at boot, like the web app does.
  parseAssetConfig(process.env);
  const client = new MongoClient(databaseConfig.mongoUri, {
    // Three job slots, the change stream and maintenance, each with a transaction.
    maxPoolSize: 12,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });
  const db = client.db(databaseConfig.database);
  const heartbeat = workerHeartbeat(db, "ai", async () => {
    const check = await inspectPrivateContextConfiguration(
      Object.keys(privateToolPermissions),
    );
    return {
      privateContext: {
        mcp: check.mcp,
        clientId: check.clientId,
        clientConfigured: check.clientConfigured,
        missingPermissions: check.missingPermissions,
        keySource: check.keySource,
        originConfigured: !!process.env.APP_ORIGIN,
      },
    };
  });
  const deps = jobDependencies(db);
  try {
    await heartbeat(mode === "disabled" ? "disabled" : "ok");
    if (process.argv.includes("--once")) {
      if (mode !== "disabled") {
        const started = performance.now();
        stepLimits = await readSettings(db)
          .then(({ settings }) => settings.runs)
          .catch(() => null);
        await jobCycle(db, deps);
        try {
          const { settings } = await readSettings(db);
          if (await maintenanceCycle(db, settings.runs.responsivenessRecording))
            await record(db, started, 200);
        } catch {
          process.exitCode = 1;
          await record(db, started, 503);
        }
      }
      await heartbeat(
        mode === "disabled" ? "disabled" : process.exitCode ? "error" : "ok",
      ).catch(() => undefined);
      return;
    }
    let concurrency = 1;
    const wake = createJobWake(db, stop.signal);
    const slots =
      mode === "disabled"
        ? Promise.resolve()
        : runJobSlots({
            slots: MAX_SLOTS,
            active: () => concurrency,
            work: () => jobCycle(db, deps),
            wait: wake.wait,
            generation: wake.generation,
            stopping: () => stopping,
          });
    try {
      do {
        let cycleState: "ok" | "error" | "disabled" =
          mode === "disabled" ? "disabled" : "ok";
        if (mode !== "disabled") {
          const started = performance.now();
          try {
            const { settings } = await readSettings(db);
            concurrency = settings.runs.workerConcurrency;
            stepLimits = settings.runs;
            if (
              await maintenanceCycle(db, settings.runs.responsivenessRecording)
            )
              await record(db, started, 200);
          } catch {
            cycleState = "error";
            await record(db, started, 503);
          }
        }
        if (jobFailed && cycleState === "ok") cycleState = "error";
        jobFailed = false;
        await heartbeat(cycleState).catch(() => undefined);
        await delay(2000, undefined, { signal: stop.signal }).catch(
          () => undefined,
        );
      } while (!stopping);
    } finally {
      // Open streams were aborted; their slots release their leases and end.
      await slots;
      await wake.close();
    }
  } finally {
    await client.close();
  }
}
void main().catch(() => {
  console.error('{"event":"ai-worker-startup","severity":"error"}');
  process.exitCode = 1;
});
