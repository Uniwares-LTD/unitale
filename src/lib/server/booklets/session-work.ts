import "server-only";
import { BSON, type Document } from "mongodb";

/**
 * The `bookletWork` reads of one booklet exchange (#64). Inside its one transaction only
 * its own writes change what a read returns, so a read answers from an earlier one until
 * the exchange writes `bookletWork` again; every write clears all of it. Each answer is a
 * copy: a caller may change the row it gets.
 */
export type WorkReads = {
  /** Exact reads: a `findOne` or a cursor's `toArray`, by their filter and options. */
  exact: Map<string, Document | Document[] | null>;
  /** Whole rows read by their unique `ownerId`, `productionId` and `callId`. */
  rows: Map<string, Document>;
  /** Advanced by every clear: a read that overlapped a write keeps nothing. */
  generation: number;
};

export function workReads(): WorkReads {
  return { exact: new Map(), rows: new Map(), generation: 0 };
}

export function clearWorkReads(reads: WorkReads) {
  reads.exact.clear();
  reads.rows.clear();
  reads.generation++;
}

/** After an `insertOne`: the row as stored, for later reads of it by its identity. */
export function rememberInserted(reads: WorkReads, row: Document) {
  const at = identity(row);
  // The server stores _id first.
  const { _id, ...rest } = row;
  if (at && _id !== undefined) reads.rows.set(at, copy({ _id, ...rest }));
}

/**
 * A copy of what the database holds or returned, for the exchange's memos (#64). A
 * BSON round trip keeps ObjectIds, Dates and the other BSON values, which
 * structuredClone would turn into plain objects, and stores undefined as null, as
 * the driver does (ignoreUndefined false).
 */
export function copyStored<T>(value: T): T {
  if (value === undefined) return value;
  return BSON.deserialize(BSON.serialize({ value }, { ignoreUndefined: false }))
    .value as T;
}
const copy = copyStored;

/** The read's options other than its session, which every read of the exchange shares. */
export function withoutSession(options: Document | undefined): Document {
  const rest = { ...options };
  delete rest.session;
  return rest;
}

function keyOf(parts: unknown[]) {
  return BSON.EJSON.stringify(parts, { relaxed: false });
}

const plain = (value: unknown): value is string | number | boolean =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

/** The row identity a filter names, when it names one by the unique callId index. */
function identity(filter: Document) {
  const { ownerId, productionId, callId } = filter;
  if (
    typeof ownerId !== "string" ||
    typeof productionId !== "string" ||
    typeof callId !== "string"
  )
    return undefined;
  return keyOf([ownerId, productionId, callId]);
}

/**
 * Whether `row` matches `filter`, for filters of plain equalities, null and `$in` lists of
 * plain values, on fields (dotted ones too) whose stored value is plain or missing;
 * `undefined` for any other filter, which the database answers.
 */
export function matches(row: Document, filter: Document): boolean | undefined {
  let all = true;
  for (const [field, wanted] of Object.entries(filter)) {
    if (field.startsWith("$")) return undefined;
    let stored: unknown = row;
    for (const part of field.split(".")) {
      if (stored === undefined || stored === null || plain(stored)) {
        // Nothing is stored under a plain value or a missing one.
        stored = undefined;
        break;
      }
      // An array on the way matches by its items: the database answers it.
      if (Object.getPrototypeOf(stored) !== Object.prototype) return undefined;
      stored = (stored as Document)[part];
    }
    if (stored !== undefined && stored !== null && !plain(stored))
      return undefined;
    if (wanted === null) {
      if (stored !== undefined && stored !== null) all = false;
      continue;
    }
    if (plain(wanted)) {
      if (stored !== wanted) all = false;
      continue;
    }
    if (
      wanted &&
      typeof wanted === "object" &&
      Object.keys(wanted).length === 1 &&
      Array.isArray((wanted as { $in?: unknown }).$in) &&
      (wanted as { $in: unknown[] }).$in.every(plain)
    ) {
      if (
        stored === undefined ||
        stored === null ||
        !(wanted as { $in: unknown[] }).$in.includes(stored)
      )
        all = false;
      continue;
    }
    return undefined;
  }
  return all;
}

/** `row` under an inclusion projection of top-level fields; `undefined` for any other. */
export function project(
  row: Document,
  projection: Document | undefined,
): Document | undefined {
  if (!projection || !Object.keys(projection).length) return row;
  const keep = new Set<string>();
  let id = true;
  for (const [field, value] of Object.entries(projection)) {
    if (field === "_id" && (value === 0 || value === false)) {
      id = false;
      continue;
    }
    if (value !== 1 && value !== true) return undefined;
    if (field.startsWith("$") || field.includes(".")) return undefined;
    keep.add(field);
  }
  // `{ _id: 0 }` alone excludes: the database answers it.
  if (!keep.size) return undefined;
  const out: Document = {};
  for (const [field, value] of Object.entries(row))
    if ((field === "_id" && id) || (field !== "_id" && keep.has(field)))
      out[field] = value;
  return out;
}

/** A `findOne` on the exchange's session, answered from earlier reads when it can be. */
export function readWorkOnce(
  reads: WorkReads,
  filter: Document | undefined,
  options: Document | undefined,
  read: () => Promise<Document | null>,
): Promise<Document | null> {
  const rest = withoutSession(options);
  const known = Object.keys(rest).every((name) => name === "projection");
  const key = keyOf(["findOne", filter ?? {}, rest]);
  if (reads.exact.has(key))
    return Promise.resolve(copy(reads.exact.get(key) as Document | null));
  const at = filter && known ? identity(filter) : undefined;
  const row = at ? reads.rows.get(at) : undefined;
  if (row) {
    const match = matches(row, filter!);
    const shown =
      match === undefined ? undefined : project(row, rest.projection);
    if (match === false) return Promise.resolve(null);
    if (match && shown) return Promise.resolve(copy(shown));
  }
  const generation = reads.generation;
  return (async () => {
    const found = await read();
    if (generation !== reads.generation) return found;
    reads.exact.set(key, copy(found));
    // A whole row, by its identity: later reads of the same row with other conditions.
    if (found && at && !rest.projection) reads.rows.set(at, copy(found));
    return found;
  })();
}

/** A cursor whose `toArray` answers from an earlier identical one; other reads pass on. */
export function readWorkCursor<C extends object>(
  reads: WorkReads,
  cursor: C,
  filter: Document | undefined,
  options: Document | undefined,
): C {
  const rest = withoutSession(options);
  const modifiers: unknown[] = [];
  const chained = new Set(["limit", "sort", "project", "skip"]);
  const proxy: C = new Proxy(cursor, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (typeof property === "string" && chained.has(property))
        return (...args: unknown[]) => {
          value.apply(target, args);
          modifiers.push([property, args]);
          return proxy;
        };
      if (property === "toArray")
        return async () => {
          const key = keyOf(["find", filter ?? {}, rest, modifiers]);
          if (reads.exact.has(key))
            return copy(reads.exact.get(key) as Document[]);
          const generation = reads.generation;
          const rows = (await value.apply(target, [])) as Document[];
          if (generation === reads.generation) reads.exact.set(key, copy(rows));
          return rows;
        };
      return value.bind(target);
    },
  });
  return proxy;
}
