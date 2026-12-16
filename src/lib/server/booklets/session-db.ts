import "server-only";
import { BSON, type ClientSession, type Collection, type Db, type Document } from "mongodb";

const bound = Symbol("booklet exchange session");
const cached = Symbol("booklet exchange production");
const memo = Symbol("booklet exchange reads");
const writes = new Set(["insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "deleteOne",
  "deleteMany", "findOneAndUpdate", "findOneAndReplace", "findOneAndDelete", "bulkWrite"]);

// Where each collection method takes its options argument.
const optionsAt: Record<string, number> = {
  findOne: 1,
  find: 1,
  countDocuments: 1,
  deleteOne: 1,
  deleteMany: 1,
  insertOne: 1,
  insertMany: 1,
  aggregate: 1,
  bulkWrite: 1,
  updateOne: 2,
  updateMany: 2,
  replaceOne: 2,
  findOneAndUpdate: 2,
  findOneAndReplace: 2,
  findOneAndDelete: 1,
  distinct: 2,
};

// Reads remembered for one transaction attempt, grouped by the collection whose
// writes drop them. A null group is never dropped: its rows cannot change once written.
type Reads = Map<string | null, Map<string, Promise<unknown>>>;
type State = { production?: Document; reads: Reads };

function boundCollection<T extends Document>(
  collection: Collection<T>,
  session: ClientSession,
  state: State,
): Collection<T> {
  return new Proxy(collection, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      const at = typeof property === "string" ? optionsAt[property] : undefined;
      if (at === undefined || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const options = (args[at] ?? {}) as { session?: ClientSession };
        if (options.session && options.session !== session)
          throw new Error("A booklet exchange runs every operation on its own session.");
        args[at] = { ...options, session };
        // Any write to a production drops the copy; the repository's save sets it again.
        if (collection.collectionName === "bookletProductions" && writes.has(property as string)) delete state.production;
        // Any write to a collection drops what the exchange remembered of it.
        if (writes.has(property as string)) state.reads.delete(collection.collectionName);
        return value.apply(target, args);
      };
    },
  });
}

/**
 * A view of `db` whose every collection operation runs on `session`. The booklet
 * exchange (#64) runs the existing repository and tool code on it, so all of a turn's
 * record writes commit together in one transaction; `bookletContext().transaction`
 * then runs its effect on this session instead of opening another.
 */
export function sessionDb(db: Db, session: ClientSession): Db {
  // Built inside each transaction attempt, so a retried attempt starts with nothing remembered.
  const state: State = { reads: new Map() };
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === bound) return session;
      if (property === cached || property === memo) return state;
      const value = Reflect.get(target, property, receiver);
      if (property === "collection")
        return (name: string, options?: object) =>
          boundCollection(target.collection(name, options), session, state);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The exchange session `db` is bound to, if any. */
export function exchangeSession(db: Db): ClientSession | undefined {
  return (db as Db & { [bound]?: ClientSession })[bound];
}

/**
 * The exchange's copy of its production, as its last save left it. Inside one exchange
 * no other writer can change it, so actions read it here instead of again (#64).
 */
export function exchangeProduction(db: Db) {
  const state = (db as Db & { [cached]?: { production?: Document } })[cached];
  return {
    get(productionId: string) {
      return state?.production?._id === productionId ? structuredClone(state.production) : undefined;
    },
    set(production: Document) {
      if (state) state.production = structuredClone(production);
    },
  };
}

/**
 * Reads remembered for the rest of this exchange's transaction attempt (#64). Outside
 * an exchange `db` has no state and every call reads. `group` names the collection
 * whose writes through this exchange drop the read; null means the rows are immutable.
 * `keep` decides whether a result is remembered, so a miss can be read again. The
 * promise is kept, so concurrent reads share one command, and a failure is forgotten.
 * Callers get a copy: one caller cannot change what another reads. Remember raw rows
 * and run every check on each call, so a check that depends on time or on the caller
 * still runs.
 *
 * Measured on a Fake compose with its review chain, the exchange transaction writes
 * only productions, work, call origins, revisions, assessments, acceptances and its
 * receipt (plus the wallet and access documents before the exchange binds). It never
 * writes orders, jobs, workflows, policies or settings, so those reads hold for the
 * whole transaction; a write through this exchange would drop them anyway.
 */
export async function exchangeRead<T>(
  db: Db,
  group: string | null,
  key: string,
  read: () => Promise<T>,
  keep: (value: T) => boolean = () => true,
): Promise<T> {
  const reads = (db as Db & { [memo]?: State })[memo]?.reads;
  if (!reads) return read();
  const entries = reads.get(group) ?? new Map<string, Promise<unknown>>();
  reads.set(group, entries);
  let pending = entries.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = read();
    entries.set(key, pending);
    pending.then(
      (value) => {
        if (!keep(value) && entries.get(key) === pending) entries.delete(key);
      },
      () => {
        if (entries.get(key) === pending) entries.delete(key);
      },
    );
  }
  return copy(await pending);
}

// A BSON round trip keeps ObjectIds, Dates and the other BSON values a row may hold;
// structuredClone would turn an ObjectId into a plain object.
function copy<T>(value: T): T {
  if (value === undefined) return value;
  return BSON.deserialize(BSON.serialize({ value })).value as T;
}

/** Remember a row this exchange has just written, after the write dropped its group. */
export function rememberExchangeRead(db: Db, group: string | null, key: string, value: unknown) {
  const reads = (db as Db & { [memo]?: State })[memo]?.reads;
  if (!reads) return;
  const entries = reads.get(group) ?? new Map<string, Promise<unknown>>();
  reads.set(group, entries);
  entries.set(key, Promise.resolve(copy(value)));
}
