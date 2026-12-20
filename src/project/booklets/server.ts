import "server-only";
import { defineServerExtension } from "../../lib/server/extensions";
import { createBookletIndexes } from "../../lib/server/booklets/repository";
import { createBookletServiceIndexes } from "../../lib/server/booklets/lifecycle";
import { createBookletMediaIndexes } from "../../lib/server/booklets/media";
import { bookletDomain, bookletDomainV2 } from "./domain";
import { bookletMcpTools } from "../../lib/server/booklets/mcp-tools";
import { bookletMcpToolsV2 } from "../../lib/server/booklets/mcp-tools-v2";
import { createBookletMcpIndexes } from "../../lib/server/booklets/mcp-transfers";
import { createBookletV2Indexes } from "../../lib/server/booklets/repository-v2";
import { reconcileOneBookletWorkV2 } from "../../lib/server/booklets/reconcile-v2";
import {
  createCallOriginIndexes,
  createFakeRunIndexes,
} from "../../lib/server/booklets/call-origins";
import { creativeFieldsSchema } from "../../lib/server/booklets/documents";
import { createAutoContinueIndexes } from "../../lib/server/booklets/auto-continue";
import { createResponsivenessIndexes } from "../../lib/server/booklets/responsiveness";
import {
  createStorageCleanupIndexes,
  migrateStorageCleanup,
  storageIndexes,
} from "../../lib/server/booklets/storage-cleanup";
import { verifyIndexes } from "../../lib/server/migration-verifiers";
import {
  resetBooklets,
  verifyBookletsReset,
} from "../../lib/server/booklets/reset";
import { requestBookletStop } from "../../lib/server/booklets/stop-requests";
async function indexes(db: Parameters<typeof createBookletIndexes>[0]) {
  await createBookletIndexes(db);
  await createBookletServiceIndexes(db);
  await createBookletMediaIndexes(db);
}
export const bookletsServerExtension = defineServerExtension({
  module: "booklets",
  reconcile: reconcileOneBookletWorkV2,
  productTypes: [
    { id: "booklet", schemaVersion: 1, fields: creativeFieldsSchema },
  ],
  indexes: async (db) => {
    await indexes(db);
    await createBookletMcpIndexes(db);
    await createBookletV2Indexes(db);
    await createCallOriginIndexes(db);
    await createFakeRunIndexes(db);
    await createResponsivenessIndexes(db);
    await createStorageCleanupIndexes(db);
    await createAutoContinueIndexes(db);
  },
  domainAdapters: [bookletDomain, bookletDomainV2],
  // D23: a suspension or a cancelled booklet Run flags the production (#64 R3).
  accessRevoked: (db, uid, session) =>
    requestBookletStop(db, { ownerId: uid }, "account", session),
  runCancelled: async (db, job, session) => {
    const target = job.run?.target;
    if (target?.adapter === "booklet" && target.version === "2")
      await requestBookletStop(
        db,
        { ownerId: job.uid, productionId: target.id },
        "run",
        session,
      );
  },
  mcpTools: [...bookletMcpTools, ...bookletMcpToolsV2],
  migrations: [
    {
      id: "booklets:0001-repositories",
      description:
        "Create owned booklet repository indexes without converting existing records.",
      run: createBookletIndexes,
    },
    {
      id: "booklets:0002-lifecycle-media",
      description:
        "Add booklet lifecycle receipts and immutable private media indexes.",
      run: indexes,
    },
    {
      id: "booklets:0003-mcp",
      description:
        "Add bounded booklet MCP transfer and trusted publication binding indexes.",
      run: createBookletMcpIndexes,
    },
    {
      id: "booklets:0004-manager-state",
      description:
        "Add v2 Manager work, assessment and acceptance indexes without converting records.",
      run: createBookletV2Indexes,
    },
    {
      id: "booklets:0005-call-origins",
      description:
        "Add indexes for Real or Fake call records without converting or labelling older work.",
      releasePhase: "before-release",
      verify: verifyIndexes([
        {
          collection: "bookletCallOrigins",
          key: { ownerId: 1, productionId: 1, callId: 1 },
        },
        {
          collection: "bookletCallOrigins",
          key: { simulated: 1, createdAt: -1 },
        },
        { collection: "bookletCallOrigins", key: { ownerId: 1, simulated: 1 } },
      ]),
      run: createCallOriginIndexes,
    },
    {
      id: "booklets:0006-fake-runs",
      description:
        "Add a partial index of booklet Runs made on the fake provider, without converting records.",
      releasePhase: "before-release",
      verify: verifyIndexes([
        {
          collection: "aiJobs",
          name: "booklet_fake_runs",
          key: { uid: 1, "run.target.id": 1, createdAt: -1 },
          partialFilterExpression: {
            "binding.mode": "fake",
            "run.target.adapter": "booklet",
          },
        },
      ]),
      run: createFakeRunIndexes,
    },
    {
      id: "booklets:0007-responsiveness",
      description:
        "Add the 30-day responsiveness round collection indexes and a partial index of booklet tool records by production, without converting records.",
      releasePhase: "before-release",
      verify: verifyIndexes([
        {
          collection: "responsivenessRounds",
          name: "responsiveness_rounds_30_days",
          key: { createdAt: 1 },
          expireAfterSeconds: 30 * 86400,
        },
        {
          collection: "responsivenessRounds",
          name: "responsiveness_rounds_pending",
          key: { builtAt: 1, receivedAt: 1 },
        },
        {
          collection: "responsivenessRounds",
          name: "responsiveness_rounds_received",
          key: { receivedAt: 1 },
        },
        {
          collection: "runtimeLogs",
          name: "runtime_production_time",
          key: { productionId: 1, timestamp: 1 },
          partialFilterExpression: { productionId: { $exists: true } },
        },
      ]),
      run: createResponsivenessIndexes,
    },
    {
      id: "booklets:0008-reset",
      description:
        "Delete every booklet with its image files, work and Runs (owner-approved reset); credit ledger, consumption and audit records stay.",
      releasePhase: "before-release",
      verify: verifyBookletsReset,
      run: (db) => resetBooklets(db),
    },
    {
      id: "booklets:0009-transfer-expiry",
      description:
        "Expire MCP transfer rows and their parts 30 days after creation, and add a partial index of unfinished booklet originals, without converting other records.",
      releasePhase: "before-release",
      verify: verifyIndexes(storageIndexes),
      run: migrateStorageCleanup,
    },
    {
      id: "booklets:0010-reset",
      description:
        "Discard booklets made before package 0.6.0 and the object-store requirement, with their image files (size variants included), work and Runs (owner-approved reset); credit ledger, consumption and audit records stay.",
      releasePhase: "before-release",
      verify: verifyBookletsReset,
      run: (db) => resetBooklets(db),
    },
  ],
});
