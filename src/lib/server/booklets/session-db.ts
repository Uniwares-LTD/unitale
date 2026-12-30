import "server-only";
import {
  type ClientSession,
  type Collection,
  type Db,
  type Document,
  MongoClientBulkWriteError,
  MongoServerError,
} from "mongodb";
import {
  clearWorkReads,
  copyStored,
  matches,
  project,
  readWorkCursor,
  readWorkOnce,
  rememberInserted,
  withoutSession,
  workReads,
  type WorkReads,
} from "./session-work";

const bound = Symbol("booklet exchange session");
const cached = Symbol("booklet exchange production");
const memo = Symbol("booklet exchange reads");
const call = Symbol("booklet exchange call");
const writes = new Set([
  "insertOne",
  "insertMany",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndUpdate",
  "findOneAndReplace",
  "findOneAndDelete",
  "bulkWrite",
]);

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

/**
 * The exchange's state beside its session. `staged`: the production's saves not yet
 * written, with the version the database holds; `work`: `bookletWork` reads (#64).
 */
type ExchangeState = {
  production?: Document;
  staged?: {
    base: number;
    write: (production: Document, base: number) => Promise<void>;
  };
  /** The staged production's write while it runs; other operations wait for it. */
  flushing?: Promise<void>;
  /** Set while the flush starts its own write, which must not wait for itself. */
  ownWrite?: boolean;
  /** The staged save is the last one: it is sent with the records that wait (`close`). */
  closing?: boolean;
  work: WorkReads;
  /** Reads remembered for this attempt (`exchangeRead`). */
  reads: Reads;
  /**
   * Whole rows this attempt has read, by collection and `_id`; null when no such row
   * exists. A write to the collection drops them (`knownRow`).
   */
  rows: Map<string, Map<string, Document | null>>;
  /** Revisions and assessments this attempt inserted, oldest first. */
  inserted: Map<string, Document[]>;
  /**
   * Inserts not sent yet, oldest first (`exchangeTransaction`); undefined where nobody
   * would send them, so every insert is sent at once.
   */
  pending?: Waiting[];
  /** The last send of them, which every later read waits for. */
  sending?: Promise<void>;
};
/** A write not sent yet: a new record, or the production's last save. */
type Waiting = { collection: string; document: Document; replaces?: Document };
/**
 * Collections whose rows an exchange only adds. Nothing in it needs their insert before
 * it commits, so they are sent together. A read or another write of one of them sends
 * all that wait first.
 */
const addOnly = new Set([
  "bookletRevisions",
  "bookletAssessments",
  "bookletAcceptances",
  "bookletCallOrigins",
  "bookletRepositoryWrites",
]);

/** Sends every waiting insert, after the send before it. */
function sendInserts(
  db: Db,
  session: ClientSession,
  state: ExchangeState,
): Promise<void> {
  if (!state.pending?.length) return state.sending ?? Promise.resolve();
  const send = () => sendWaiting(db, session, state);
  return (state.sending = state.sending ? state.sending.then(send) : send());
}

/** One command for all that wait, in the order they were made. */
async function sendWaiting(
  db: Db,
  session: ClientSession,
  state: ExchangeState,
) {
  const waiting = state.pending;
  if (!waiting?.length) return;
  state.pending = [];
  await sendTogether(db, session, waiting);
}

async function sendTogether(
  db: Db,
  session: ClientSession,
  waiting: Waiting[],
) {
  try {
    return await db.client.bulkWrite(
      waiting.map(({ collection, document, replaces }) => {
        const namespace = db.databaseName + "." + collection;
        return replaces
          ? {
              name: "replaceOne" as const,
              namespace,
              filter: replaces,
              replacement: document,
            }
          : { name: "insertOne" as const, namespace, document };
      }),
      { session },
    );
  } catch (error) {
    if (!(error instanceof MongoClientBulkWriteError)) throw error;
    // The driver hides the server's error in this one, with the label that makes
    // `withTransaction` run a collided transaction again.
    if (error.cause instanceof MongoServerError) throw error.cause;
    const [refused] = error.writeErrors.values();
    throw refused
      ? new MongoServerError({ message: refused.message, code: refused.code })
      : error;
  }
}

/** The cursor's reads, each after the inserts that wait have been sent. */
function afterInserts<C extends object>(
  cursor: C,
  send: () => Promise<void>,
): C {
  const proxy: C = new Proxy(cursor, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === Symbol.asyncIterator)
        return async function* () {
          await send();
          yield* target as unknown as AsyncIterable<unknown>;
        };
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (
          ["toArray", "next", "hasNext", "tryNext", "forEach"].includes(
            property as string,
          )
        )
          return send().then(() => value.apply(target, args));
        const result = value.apply(target, args);
        return result === target ? proxy : result;
      };
    },
  });
  return proxy;
}
// Operations that return a cursor: a staged production cannot be written before them.
const cursors = new Set(["find", "aggregate"]);

/** Writes the staged production, then keeps it as the exchange's copy. */
function flush(state: ExchangeState): Promise<void> {
  // A save staged while the previous one was writing is written after it.
  if (state.flushing) return state.flushing.then(() => flush(state));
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
    .then(
      () => {
        // The write dropped the copy; keep it unless a later save staged a newer one.
        if (!state.staged) state.production = production;
      },
      (error) => {
        // Keep the save visible, so closing the exchange still refuses to commit.
        if (!state.staged) state.staged = staged;
        throw error;
      },
    )
    .finally(() => {
      state.flushing = undefined;
    });
  return state.flushing;
}

function boundCollection<T extends Document>(
  db: Db,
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
          throw new Error(
            "A booklet exchange runs every operation on its own session.",
          );
        args[at] = { ...options, session };
        const name = property as string;
        // Any write to a collection drops what the exchange remembered of it.
        if (writes.has(name)) {
          state.reads.delete(collection.collectionName);
          state.rows.delete(collection.collectionName);
        }
        if (collection.collectionName === "bookletWork") {
          // Inside the one transaction only its own writes change what a read returns (#64).
          if (writes.has(name)) {
            clearWorkReads(state.work);
            return (async () => {
              try {
                const result = await value.apply(target, args);
                clearWorkReads(state.work);
                // The driver gave the inserted row its _id: it is the row as stored.
                if (name === "insertOne")
                  rememberInserted(state.work, args[0] as Document);
                // A whole row an update returned, as stored after it (#64): no read back.
                if (
                  name === "findOneAndUpdate" &&
                  result &&
                  typeof result === "object"
                ) {
                  const opts = args[2] as {
                    projection?: unknown;
                    returnDocument?: string;
                    includeResultMetadata?: boolean;
                  };
                  if (
                    opts.returnDocument === "after" &&
                    !opts.projection &&
                    !opts.includeResultMetadata
                  )
                    rememberInserted(state.work, result as Document);
                }
                return result;
              } catch (error) {
                clearWorkReads(state.work);
                throw error;
              }
            })();
          }
          if (name === "findOne")
            return readWorkOnce(
              state.work,
              args[0] as Document,
              args[1] as Document,
              () => value.apply(target, args),
            );
          if (name === "find")
            return readWorkCursor(
              state.work,
              value.apply(target, args),
              args[0] as Document,
              args[1] as Document,
            );
          return value.apply(target, args);
        }
        if (addOnly.has(collection.collectionName) && state.pending) {
          const document = args[0] as Document;
          if (
            name === "insertOne" &&
            document._id !== undefined &&
            !Object.keys(withoutSession(options as Document)).length
          ) {
            // A copy, as the driver would have sent it now.
            state.pending.push({
              collection: collection.collectionName,
              document: copyStored(document),
            });
            return Promise.resolve({
              acknowledged: true,
              insertedId: document._id,
            });
          }
          const send = () => sendInserts(db, session, state);
          if (cursors.has(name))
            return afterInserts(value.apply(target, args), send);
          if (name !== "findOne")
            return send().then(() => value.apply(target, args));
        }
        if (name === "findOne") {
          const known = knownRow(
            state,
            collection.collectionName,
            args[0] as Document | undefined,
            args[1] as Document,
          );
          if (known !== undefined) return Promise.resolve(known);
        }
        if (collection.collectionName !== "bookletProductions") {
          const id = (args[0] as Document | undefined)?._id;
          if (
            name === "findOne" &&
            typeof id === "string" &&
            !Object.keys(withoutSession(args[1] as Document)).length
          ) {
            const rows = rowsOf(state, collection.collectionName);
            return (async () => {
              await sendInserts(db, session, state);
              const found = (await value.apply(target, args)) as Document;
              // A write meanwhile dropped `rows`, so nothing stale is kept.
              if (found) rows.set(id, copyStored(found));
              return found;
            })();
          }
          if (name === "findOne" && addOnly.has(collection.collectionName))
            return sendInserts(db, session, state).then(() =>
              value.apply(target, args),
            );
          return value.apply(target, args);
        }
        if (cursors.has(name)) {
          if (state.staged)
            throw new Error(
              "A booklet exchange writes its production before reading it with a cursor.",
            );
          return value.apply(target, args);
        }
        // Any other read or write of a production first writes the staged one (#64).
        const own = state.ownWrite;
        state.ownWrite = false;
        // The last save goes first in one command with the records that still wait.
        if (own && state.closing && name === "replaceOne") {
          const waiting: Waiting[] = [
            {
              collection: collection.collectionName,
              document: args[1] as Document,
              replaces: args[0] as Document,
            },
            ...(state.pending ?? []),
          ];
          state.pending = [];
          delete state.production;
          return sendTogether(db, session, waiting);
        }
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

function rowsOf(state: ExchangeState, collection: string) {
  const rows = state.rows.get(collection) ?? new Map<string, Document | null>();
  state.rows.set(collection, rows);
  return rows;
}

/**
 * The answer to a `findOne` that names a row this attempt already holds by its `_id`:
 * the transaction reads one snapshot, so only its own writes, which drop the row, could
 * change it. The rest of the filter is checked on the row. `undefined`: ask the database.
 */
function knownRow(
  state: ExchangeState,
  collection: string,
  filter: Document | undefined,
  options: Document | undefined,
): Document | null | undefined {
  // A production with an unwritten save is written before it is read (`flush`).
  if (collection === "bookletProductions" && (state.staged || state.flushing))
    return undefined;
  const id = filter?._id;
  if (typeof id !== "string") return undefined;
  const row = state.rows.get(collection)?.get(id);
  if (row === undefined) return undefined;
  const rest = withoutSession(options);
  if (Object.keys(rest).some((name) => name !== "projection")) return undefined;
  if (row === null) return null;
  const match = matches(row, filter!);
  if (match === undefined) return undefined;
  if (!match) return null;
  const shown = project(row, rest.projection);
  return shown === undefined ? undefined : copyStored(shown);
}

/** What `readAhead` fetches: rows by `_id`, and work rows by their unique identity. */
export type Ahead = {
  /** The production; its book comes with it. */
  productionId: string;
  rows: { collection: string; id: string }[];
  work: { ownerId: string; callIds: string[] };
  /** The Run's workflow registration for the production's profile (`policyRowKey`). */
  policy?: { orchestratorId: string; configurationRevision: number };
};

/** One workflow registration without its Manager graph, as an attempt remembers it. */
export const policyRowKey = (filter: {
  profileId: unknown;
  profileRevision: unknown;
  orchestratorId: unknown;
  configurationRevision: unknown;
}) =>
  "row " +
  JSON.stringify([
    filter.profileId,
    filter.profileRevision,
    filter.orchestratorId,
    filter.configurationRevision,
  ]);

/**
 * Read the rows a transaction is known to need in one command, before anything asks for
 * them one by one. Each command waits for a whole trip to the database, and a session
 * runs one at a time, so ten reads by id cost ten trips. The command runs on the same
 * session and snapshot as the reads it replaces, and every read still runs its own
 * filter and checks on the row, ownership included. A row that is not listed, or a
 * filter that cannot be checked here, is read as before.
 */
export async function readAhead(db: Db, ahead: Ahead) {
  const state = (db as Db & { [memo]?: ExchangeState })[memo];
  if (!state) return;
  const { productionId, work } = ahead;
  // `$lookup`, because a transaction refuses `$unionWith`.
  const [found] = await db
    .collection("bookletProductions")
    .aggregate<{ production: Document; book: Document[] } & Document>([
      { $match: { _id: productionId } },
      { $project: { _id: 0, production: "$$ROOT" } },
      {
        $lookup: {
          from: "bookletBooks",
          localField: "production.bookletId",
          foreignField: "_id",
          as: "book",
        },
      },
      ...ahead.rows.map(({ collection, id }, n) => ({
        $lookup: {
          from: collection,
          pipeline: [{ $match: { _id: id } }],
          as: "row" + n,
        },
      })),
      ...(work.callIds.length
        ? [
            {
              $lookup: {
                from: "bookletWork",
                pipeline: [
                  {
                    $match: {
                      ownerId: work.ownerId,
                      productionId,
                      callId: { $in: work.callIds },
                    },
                  },
                ],
                as: "work",
              },
            },
          ]
        : []),
      ...(ahead.policy
        ? [
            {
              $lookup: {
                from: "bookletWorkflowPolicies",
                localField:
                  "production.creativeConfigSnapshot.executionProfileId",
                foreignField: "profileId",
                let: {
                  revision:
                    "$production.creativeConfigSnapshot.executionProfileRevision",
                },
                pipeline: [
                  {
                    $match: {
                      ...ahead.policy,
                      $expr: { $eq: ["$profileRevision", "$$revision"] },
                    },
                  },
                  { $project: { managerGraph: 0 } },
                ],
                as: "policy",
              },
            },
          ]
        : []),
    ])
    .toArray();
  // No such production: the reads that follow say so, each with its own refusal.
  if (!found) return;
  rowsOf(state, "bookletProductions").set(productionId, found.production);
  for (const book of found.book)
    rowsOf(state, "bookletBooks").set(String(book._id), book);
  ahead.rows.forEach(({ collection, id }, n) =>
    rowsOf(state, collection).set(id, found["row" + n][0] ?? null),
  );
  for (const row of found.work ?? []) rememberInserted(state.work, row);
  if (ahead.policy) {
    const profile = found.production.creativeConfigSnapshot;
    rememberExchangeRead(
      db,
      "bookletWorkflowPolicies",
      policyRowKey({
        profileId: profile?.executionProfileId,
        profileRevision: profile?.executionProfileRevision,
        ...ahead.policy,
      }),
      found.policy[0] ?? null,
    );
  }
}

/**
 * A view of `db` whose every collection operation runs on `session`. The booklet
 * exchange (#64) runs the existing repository and tool code on it, so all of a turn's
 * record writes commit together in one transaction; `bookletContext().transaction`
 * then runs its effect on this session instead of opening another.
 */
export function sessionDb(db: Db, session: ClientSession): Db {
  // Built inside each transaction attempt, so a retried attempt starts with nothing remembered.
  const state: ExchangeState = {
    work: workReads(),
    reads: new Map(),
    rows: new Map(),
    inserted: new Map(),
  };
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === bound) return session;
      if (property === cached || property === memo) return state;
      const value = Reflect.get(target, property, receiver);
      if (property === "collection")
        return (name: string, options?: object) =>
          boundCollection(
            target,
            target.collection(name, options),
            session,
            state,
          );
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * A view of `db` that marks work done for a booklet exchange call outside its one
 * transaction: the picture retention before it, the early checks and the reply after
 * it (#64 R3, D23). `bookletContext().transaction` runs those in a plain transaction
 * instead of the wallet's: no turn reads or writes the account or the credits.
 */
export function exchangeCallDb(db: Db): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === call) return true;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Whether `db` belongs to a booklet exchange call. */
export function inExchangeCall(db: Db) {
  return (db as Db & { [call]?: boolean })[call] === true;
}

/**
 * A transaction with the wallet transaction's options (snapshot reads, majority
 * writes, `withTransaction` retries) and none of its wallet work (#64 R2, item 3a).
 */
export async function plainTransaction<T>(
  db: Db,
  effect: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const session = db.client.startSession();
  try {
    let result!: T;
    await session.withTransaction(
      async () => {
        result = await effect(session);
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } },
    );
    return result;
  } finally {
    await session.endSession();
  }
}

/**
 * One exchange's transaction: `effect` runs on a session-bound view of `db`
 * (`sessionDb`), and the records it only adds are sent together before the commit, with
 * the production's last save. Each attempt starts with nothing remembered and nothing
 * waiting.
 */
export function exchangeTransaction<T>(
  db: Db,
  effect: (bound: Db, session: ClientSession) => Promise<T>,
): Promise<T> {
  return plainTransaction(db, async (session) => {
    const view = sessionDb(db, session);
    const state = (view as Db & { [memo]: ExchangeState })[memo];
    state.pending = [];
    const result = await effect(view, session);
    if (state.closing) {
      // An earlier send may still run: a session takes one command at a time.
      await state.sending;
      await flush(state);
    }
    await sendInserts(db, session, state);
    return result;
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
      return state?.production?._id === productionId
        ? structuredClone(state.production)
        : undefined;
    },
    set(production: Document) {
      if (!state) return;
      if (state.staged && state.production?._id !== production._id)
        throw new Error(
          "A booklet exchange writes its production before reading another.",
        );
      state.production = structuredClone(production);
    },
    /**
     * Keeps a save in the exchange's copy and writes it once, at `flush` or before any
     * other operation on the production (#64). `base`: the version the save expected;
     * the write checks the version the database holds, the first unwritten save's base.
     */
    stage(
      production: Document,
      base: number,
      write: (production: Document, base: number) => Promise<void>,
    ) {
      if (!state)
        throw new Error("Only a booklet exchange stages its production.");
      if (state.staged && state.production?._id !== production._id)
        throw new Error("A booklet exchange stages one production.");
      state.staged = { base: state.staged?.base ?? base, write };
      state.closing = false;
      state.production = structuredClone(production);
    },
    /**
     * The staged save is the exchange's last: `exchangeTransaction` writes it in one
     * command with the records still waiting. Elsewhere it is written now.
     */
    close(): Promise<void> {
      if (!state) return Promise.resolve();
      if (!state.pending) return flush(state);
      state.closing = !!state.staged;
      return Promise.resolve();
    },
    /** Whether a save is not written yet, nor left for the end by `close`. */
    staged() {
      return !!state?.staged && !state.closing;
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
 * receipt. It never writes orders, jobs, workflows, policies or settings, so those
 * reads hold for the whole transaction; a write through this exchange would drop them
 * anyway.
 */
export async function exchangeRead<T>(
  db: Db,
  group: string | null,
  key: string,
  read: () => Promise<T>,
  keep: (value: T) => boolean = () => true,
): Promise<T> {
  const reads = (db as Db & { [memo]?: ExchangeState })[memo]?.reads;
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

const copy = copyStored;

/** Remember a row this exchange has just written, after the write dropped its group. */
export function rememberExchangeRead(
  db: Db,
  group: string | null,
  key: string,
  value: unknown,
) {
  const reads = (db as Db & { [memo]?: ExchangeState })[memo]?.reads;
  if (!reads) return;
  const entries = reads.get(group) ?? new Map<string, Promise<unknown>>();
  reads.set(group, entries);
  entries.set(key, Promise.resolve(copy(value)));
}

type Immutable = { _id: string; ownerId: string };
const immutableKey = (collection: string, ownerId: string, id: string) =>
  collection + " id " + JSON.stringify([ownerId, id]);

/**
 * Read one owned revision or assessment by id. Both collections are insert-only, so a
 * found row holds for the whole exchange transaction attempt (#64): later reads by id,
 * whatever their other filter fields, are served from the attempt's memo. Callers check
 * production, hash and other fields on the row. A miss is read again: the exchange may
 * insert the row later, and `rememberImmutable` records it when it does.
 */
export function readImmutable<T extends Immutable>(
  db: Db,
  collection: "bookletRevisions" | "bookletAssessments",
  ownerId: string,
  id: string,
  session?: ClientSession,
): Promise<T | null> {
  return exchangeRead(
    db,
    null,
    immutableKey(collection, ownerId, id),
    () =>
      db.collection<T>(collection).findOne({ _id: id, ownerId } as never, {
        session,
      }) as Promise<T | null>,
    (found) => found !== null,
  );
}

/**
 * Read several owned revisions by id in one command, and remember each row, so the
 * single reads that follow in the same attempt send nothing (one-package P1a fills).
 * Rows the attempt already holds (read or inserted earlier) are served from its memo,
 * and only the others are read; with none missing, nothing is sent (K9 review F8).
 */
export async function readImmutables<T extends Immutable>(
  db: Db,
  collection: "bookletRevisions" | "bookletAssessments",
  ownerId: string,
  ids: string[],
  session?: ClientSession,
): Promise<T[]> {
  if (!ids.length) return [];
  const entries = (db as Db & { [memo]?: ExchangeState })[memo]?.reads.get(
    null,
  );
  const known: T[] = [];
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const entry = entries?.get(immutableKey(collection, ownerId, id));
    const row = entry ? ((await entry) as T | null) : null;
    if (row) known.push(copy(row) as T);
    else missing.push(id);
  }
  if (!missing.length) return known;
  const rows = (await db
    .collection<T>(collection)
    .find({ _id: { $in: missing }, ownerId } as never, { session })
    .toArray()) as T[];
  for (const row of rows)
    rememberExchangeRead(
      db,
      null,
      immutableKey(collection, ownerId, row._id),
      row,
    );
  return [...known, ...rows];
}

/** An owned ready original picture, as its size and identity checks read it. */
export type OriginalRow = {
  _id: string;
  bytes?: number;
  sha256?: string;
  productionId?: string;
  attachments?: string[];
};

/**
 * Read owned ready originals by asset ID in one command, remembered for the rest of the
 * exchange attempt until it writes an asset (K10 review F7): the page fill sizes them and
 * the registration then checks the same rows without reading them again. A miss is
 * remembered as null. Outside an exchange every call reads.
 */
export async function readOriginals(
  db: Db,
  ownerId: string,
  ids: string[],
  session?: ClientSession,
): Promise<Map<string, OriginalRow | null>> {
  const key = (id: string) => "original " + JSON.stringify([ownerId, id]);
  const entries = (db as Db & { [memo]?: ExchangeState })[memo]?.reads.get(
    "bookletAssets",
  );
  const found = new Map<string, OriginalRow | null>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const entry = entries?.get(key(id));
    if (entry) found.set(id, copy(await entry) as OriginalRow | null);
    else missing.push(id);
  }
  if (!missing.length) return found;
  const rows = (await db
    .collection("bookletAssets")
    .find(
      {
        _id: { $in: missing },
        ownerId,
        state: "ready",
        originalAssetId: null,
      } as never,
      {
        projection: { bytes: 1, sha256: 1, productionId: 1, attachments: 1 },
        session,
      },
    )
    .toArray()) as unknown as OriginalRow[];
  for (const id of missing) {
    const row = rows.find((r) => r._id === id) ?? null;
    found.set(id, row);
    rememberExchangeRead(db, "bookletAssets", key(id), row);
  }
  return found;
}

/** Record a revision or assessment this exchange has just inserted. */
export function rememberImmutable(
  db: Db,
  collection: "bookletRevisions" | "bookletAssessments",
  row: Immutable,
) {
  rememberExchangeRead(
    db,
    null,
    immutableKey(collection, row.ownerId, row._id),
    row,
  );
  const inserted = (db as Db & { [memo]?: ExchangeState })[memo]?.inserted;
  if (!inserted) return;
  const rows = inserted.get(collection) ?? [];
  inserted.set(collection, rows);
  rows.push(copy(row));
}

/**
 * Copies of the rows of `collection` this exchange attempt inserted, oldest first; empty
 * outside an exchange. A caller may answer a query from them only when it applies every
 * condition of the query and the newest match is necessarily the query's first result.
 */
export function exchangeInserted<T>(
  db: Db,
  collection: "bookletRevisions" | "bookletAssessments",
): T[] {
  const rows =
    (db as Db & { [memo]?: ExchangeState })[memo]?.inserted.get(collection) ??
    [];
  return rows.map((row) => copy(row) as T);
}
