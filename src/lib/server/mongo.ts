import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { BSON, MongoClient } from "mongodb";
import { getDatabaseConfig } from "./database-config";

const globalMongo = globalThis as typeof globalThis & {
  unibaseMongo?: { uri: string; client: MongoClient };
};
/**
 * Database work of one request (#64 R2): commands, their time and reply bytes, counted
 * for the code running inside `dbMeter.run`. Monitoring reads only sizes and durations.
 */
export type DbMeter = { commands: number; ms: number; bytes: number };
export const dbMeter = new AsyncLocalStorage<DbMeter>();
/** Adds the meter's listeners; the client needs `monitorCommands`. */
export function meterCommands(client: MongoClient) {
  client.on("commandSucceeded", (event) => {
    const store = dbMeter.getStore();
    if (!store) return;
    store.commands++;
    store.ms += event.duration;
    try {
      store.bytes += BSON.calculateObjectSize(event.reply as BSON.Document);
    } catch {
      /* Sizes are advisory. */
    }
  });
  client.on("commandFailed", (event) => {
    const store = dbMeter.getStore();
    if (!store) return;
    store.commands++;
    store.ms += event.duration;
  });
  return client;
}
export function database() {
  const { mongoUri, database: name } = getDatabaseConfig();
  if (!globalMongo.unibaseMongo || globalMongo.unibaseMongo.uri !== mongoUri) {
    globalMongo.unibaseMongo = {
      uri: mongoUri,
      client: meterCommands(
        new MongoClient(mongoUri, {
          maxPoolSize: 10,
          serverSelectionTimeoutMS: 5000,
          connectTimeoutMS: 5000,
          monitorCommands: true,
        }),
      ),
    };
  }
  return globalMongo.unibaseMongo.client.db(name);
}
