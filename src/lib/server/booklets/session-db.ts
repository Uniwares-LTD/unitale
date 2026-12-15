import "server-only";
import type { ClientSession, Collection, Db, Document } from "mongodb";

const bound = Symbol("booklet exchange session");
const cached = Symbol("booklet exchange production");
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

function boundCollection<T extends Document>(
  collection: Collection<T>,
  session: ClientSession,
  state: { production?: Document },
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
  const state: { production?: Document } = {};
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === bound) return session;
      if (property === cached) return state;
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
