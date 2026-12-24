import "server-only";
import type { Db } from "mongodb";
import type { RuntimeRecord } from "../../log-policy";
import { writeWithin } from "../db-time";
export type StoredRuntimeRecord = Omit<RuntimeRecord, "timestamp"> & {
  _id: string;
  timestamp: Date;
};

export async function writeRuntimeRecord(
  db: Db,
  record: RuntimeRecord,
  timeoutMS: number,
  // A fixed ID makes a once-only record (a second insert fails as a duplicate).
  id: string = crypto.randomUUID(),
) {
  await writeWithin(timeoutMS, (limit) =>
    db.collection<StoredRuntimeRecord>("runtimeLogs").insertOne(
      {
        _id: id,
        timestamp: new Date(record.timestamp),
        event: record.event,
        severity: record.severity,
        ...(record.clientId ? { clientId: record.clientId } : {}),
        ...(record.toolName ? { toolName: record.toolName } : {}),
        ...(record.outcome ? { outcome: record.outcome } : {}),
        ...(record.phases ? { phases: record.phases } : {}),
        ...(record.runId ? { runId: record.runId } : {}),
        ...(record.productionId ? { productionId: record.productionId } : {}),
        ...(record.turn === undefined ? {} : { turn: record.turn }),
        ...(record.daily ? { daily: record.daily } : {}),
        ...("step" in record && record.step ? { step: record.step } : {}),
        ...("stream" in record && record.stream
          ? { stream: record.stream }
          : {}),
        ...(record.status === undefined ? {} : { status: record.status }),
        ...(record.durationMs === undefined
          ? {}
          : { durationMs: record.durationMs }),
        ...(record.requestId === undefined
          ? {}
          : { requestId: record.requestId }),
      },
      limit,
    ),
  );
}
export async function createRuntimeIndexes(db: Db) {
  await db
    .collection("runtimeLogs")
    .createIndex(
      { timestamp: 1 },
      { expireAfterSeconds: 30 * 86400, name: "runtime_retention_30_days" },
    );
  await db.collection("runtimeLogs").createIndex({ timestamp: -1, _id: -1 });
  await db
    .collection("runtimeLogs")
    .createIndex({ severity: 1, timestamp: -1, _id: -1 });
  await db
    .collection("runtimeLogs")
    .createIndex({ event: 1, timestamp: -1, _id: -1 });
  await db.collection("runtimeLogs").createIndex({ requestId: 1 });
  await db
    .collection("auditEvents")
    .createIndex({ actorUid: 1, timestamp: -1, _id: -1 });
  await db
    .collection("auditEvents")
    .createIndex({ targetUid: 1, timestamp: -1, _id: -1 });
}
