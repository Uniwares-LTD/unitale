import "server-only";
import type { ClientSession, Collection, Db, Document } from "mongodb";
import {
  clearWorkReads,
  readWorkCursor,
  readWorkOnce,
  rememberInserted,
  workReads,
  type WorkReads,
} from "./session-work";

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

/**
 * The exchange's state beside its session. `staged`: the production's saves not yet
 * written, with the version the database holds; `work`: `bookletWork` reads (#64).
 */
type ExchangeState = {
  production?: Document;
  staged?: { base: number; write: (production: Document, base: number) => Promise<void> };
  /** The staged production's write while it runs; other operations wait for it. */
  flushing?: Promise<void>;
  /** Set while the flush starts its own write, which must not wait for itself. */
  ownWrite?: boolean;
  work: WorkReads;
};
// Operations that return a cursor: a staged production cannot be written before them.
const cursors = new Set(["find", "aggregate"]);

/** Writes the staged production, then keeps it as the exchange's copy. */
function flush(state: ExchangeState): Promise<void> {
  if (state.flushing) return state.flushing;
  const staged = state.staged;
  const production = state.production;
  if (!staged || !production) return Promise.resolve();
  state.staged = undefined;
  // The write's own operation on the bound collection starts synchronously, here.
  state.ownWrite = true;
  let written: Promise<void>;
  try {
    written = staged.write(production, staged.base);
  } finally {
    state.ownWrite = false;
  }
  state.flushing = written
    .then(() => {
      // The write dropped the copy; keep it unless a later save staged a newer one.
      if (!state.staged) state.production = production;
    })
    .finally(() => {
      state.flushing = undefined;
    });
  return state.flushing;
}

function boundCollection<T extends Document>(
  collection: Collection<T>,
  session: ClientSession,
  state: ExchangeState,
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
        const name = property as string;
        if (collection.collectionName === "bookletWork") {
          // Inside the one transaction only its own writes change what a read returns (#64).
          if (writes.has(name)) {
            clearWorkReads(state.work);
            return (async () => {
              try {
                const result = await value.apply(target, args);
                clearWorkReads(state.work);
                // The driver gave the inserted row its _id: it is the row as stored.
                if (name === "insertOne") rememberInserted(state.work, args[0] as Document);
                return result;
              } catch (error) {
                clearWorkReads(state.work);
                throw error;
              }
            })();
          }
          if (name === "findOne")
            return readWorkOnce(state.work, args[0] as Document, args[1] as Document, () =>
              value.apply(target, args),
            );
          if (name === "find")
            return readWorkCursor(state.work, value.apply(target, args), args[0] as Document, args[1] as Document);
          return value.apply(target, args);
        }
        if (collection.collectionName !== "bookletProductions") return value.apply(target, args);
        if (cursors.has(name)) {
          if (state.staged)
            throw new Error("A booklet exchange writes its production before reading it with a cursor.");
          return value.apply(target, args);
        }
        // Any other read or write of a production first writes the staged one (#64).
        const own = state.ownWrite;
        state.ownWrite = false;
        return (async () => {
          if (!own) await flush(state);
          // Any write to a production drops the copy; the repository's save sets it again.
          if (writes.has(name)) delete state.production;
          return value.apply(target, args);
        })();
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
  const state: ExchangeState = { work: workReads() };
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
  const state = (db as Db & { [cached]?: ExchangeState })[cached];
  return {
    get(productionId: string) {
      return state?.production?._id === productionId ? structuredClone(state.production) : undefined;
    },
    set(production: Document) {
      if (!state) return;
      if (state.staged && state.production?._id !== production._id)
        throw new Error("A booklet exchange writes its production before reading another.");
      state.production = structuredClone(production);
    },
    /**
     * Keeps a save in the exchange's copy and writes it once, at `flush` or before any
     * other operation on the production (#64). `base`: the version the save expected;
     * the write checks the version the database holds, the first unwritten save's base.
     */
    stage(production: Document, base: number, write: (production: Document, base: number) => Promise<void>) {
      if (!state) throw new Error("Only a booklet exchange stages its production.");
      if (state.staged && state.production?._id !== production._id)
        throw new Error("A booklet exchange stages one production.");
      state.staged = { base: state.staged?.base ?? base, write };
      state.production = structuredClone(production);
    },
    /** Writes the staged production, if any. */
    flush() {
      return state ? flush(state) : Promise.resolve();
    },
    /** Whether a save is not written yet. */
    staged() {
      return !!state?.staged;
    },
  };
}
