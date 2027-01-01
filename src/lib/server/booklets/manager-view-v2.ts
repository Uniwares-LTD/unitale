import "server-only";
import { briefWithReader } from "./reader-v2";
import { acceptNext, completeNext, reviseAll } from "./staleness-v2";

/* eslint-disable @typescript-eslint/no-explicit-any -- The context is the app's own untyped JSON, as the Manager reads it. */
type Obj = Record<string, any>;
const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One subject as the Manager sees it. The app bounds the index by this size. */
export function indexView(subject: Obj): Obj {
  return {
    id: subject.id,
    kind: subject.kind,
    label: subject.label,
    pageRole: subject.pageRole,
    artifacts: (subject.artifacts ?? []).map((artifact: Obj) => ({
      id: artifact.id,
      kind: artifact.kind,
      saved: typeof artifact.currentRevisionId === "string",
      accepted:
        artifact.acceptedRevisionId == null
          ? null
          : artifact.acceptedRevisionId === artifact.currentRevisionId
            ? "current"
            : "older",
      // Made from an older version of these artifacts: revise or revalidate it first.
      ...(Array.isArray(artifact.madeFromOlder) && artifact.madeFromOlder.length
        ? { madeFromOlder: artifact.madeFromOlder }
        : {}),
    })),
  };
}

/**
 * What the Manager reads (#64 P1b). The guard and the fills keep every fact; the Manager
 * sees only what it chooses with: no hashes, bindings, fences or document handles (the app
 * fills those in), each current revision of the indexed subjects once (in `sources`, in index
 * order), and lists or counts of what was left out instead of `*Complete` flags.
 */
export function managerView(context: Obj): Obj {
  const index: Obj[] = Array.isArray(context.index) ? context.index : [];
  const sources: { artifactId: string; revisionId: string }[] = [];
  for (const subject of index)
    for (const artifact of subject.artifacts ?? [])
      if (
        typeof artifact.currentRevisionId === "string" &&
        !sources.some((s) => s.revisionId === artifact.currentRevisionId)
      )
        sources.push({
          artifactId: artifact.id,
          revisionId: artifact.currentRevisionId,
        });
  const current = new Map(
    sources.map((s) => [s.artifactId, s.revisionId] as const),
  );
  const older = new Map<string, string[]>();
  for (const subject of index)
    for (const artifact of subject.artifacts ?? [])
      if (
        Array.isArray(artifact.madeFromOlder) &&
        artifact.madeFromOlder.length
      )
        older.set(artifact.id, artifact.madeFromOlder);
  // Newest first, so the rows before one are newer.
  const reviews: Obj[] = Array.isArray(context.assessments)
    ? context.assessments
    : [];
  const standing = reviews.filter(
    (row, at) => !answered(row, reviews.slice(0, at)),
  );
  const view: Obj = {
    productionId: context.productionId,
    version: context.version,
    state: context.state,
    checkpointVersion: context.checkpointVersion,
    cancelled: context.cancelled,
    checkpoint: checkpointView(context.checkpoint, current),
    usage: context.usage,
    ...(context.aiModes ? { aiModes: context.aiModes } : {}),
    stageLocks: context.stageLocks,
    retryPolicy: context.retryPolicy,
    production: isObj(context.production?.brief)
      ? {
          ...context.production,
          brief: briefWithReader(context.production.brief, context.checkpoint),
        }
      : context.production,
    index: index.map(indexView),
    // The revision to send now while work made from older work remains: the refusal any
    // other work would get, told before it is chosen (staging 2026-12-21, run 23194c5f:
    // the Manager paused, taking the style's stage lock to stop its revision).
    // The app builds it over the whole book; a context without it (older fixtures) gets it
    // from the index.
    ...(typeof context.reviseNext === "string"
      ? { reviseNext: context.reviseNext }
      : older.size
        ? {
            reviseNext: reviseAll(
              older,
              new Map(
                index.flatMap((subject) =>
                  (subject.artifacts ?? []).map(
                    (artifact: Obj) => [artifact.id, artifact.kind] as const,
                  ),
                ),
              ),
            ),
          }
        : {}),
    // What is saved but not accepted at its current revision: review and accept it before
    // complete (#251: the Manager read a null acceptanceReview as the manifest's and
    // paused). The app lists it over the whole book; older contexts get it from the index.
    ...unacceptedView(context, index),
    indexOmitted: list(context.indexOmitted),
    sources,
    contents: Object.fromEntries(
      Object.entries(isObj(context.contents) ? context.contents : {}).map(
        ([artifactId, entry]) => [
          artifactId,
          isObj(entry)
            ? Object.fromEntries(
                Object.entries(entry).filter(([key]) => key !== "revisionId"),
              )
            : entry,
        ],
      ),
    ),
    contentsOmitted: list(context.contentsOmitted),
    work: (Array.isArray(context.work) ? context.work : []).map(workView),
    workOmitted: count(context.workOmitted),
    assessments: standing.map((row) => assessmentView(row, current)),
    assessmentsOmitted:
      count(context.assessmentsOmitted) + reviews.length - standing.length,
    corrections: strip(context.corrections ?? []),
    correctionsOmitted: count(context.correctionsOmitted),
    acceptanceReview: strip(context.acceptanceReview ?? null),
    manifestReview: strip(context.manifestReview ?? null),
    // A proposal's own hashes are the app's to check; the Manager saves it by callId.
    latest: strip(context.latest ?? null),
    imageSettings: context.imageSettings ?? null,
    ...languageView(context.production?.brief?.language?.tag),
  };
  // The unaccepted list alone did not stop a finished book from pausing (#251, Book A):
  // say what to review next, or to call complete once nothing unaccepted remains, unless
  // a pass already waits or older work comes first. A stuck page-spec whose last review
  // did not know the manuscript is locked gets one re-review first (#251, Book C).
  const manifest = index
    .flatMap((subject) => subject.artifacts ?? [])
    .find((artifact: Obj) => artifact.kind === "book-manifest");
  if (
    !view.reviseNext &&
    !view.acceptanceReview &&
    typeof context.reviewNext === "string"
  ) {
    view.reviewNext = context.reviewNext;
    return view;
  }
  const next =
    view.reviseNext || view.acceptanceReview
      ? null
      : acceptNext(manifest, context.manifestReview, view.unaccepted ?? []);
  if (next) view.acceptNext = next;
  else if (!view.reviseNext && !view.acceptanceReview) {
    const finish = completeNext(
      manifest,
      context.manifestReview,
      view.unaccepted ?? [],
      view.unacceptedOmitted,
      context.currentManifestRevisionId,
      Boolean(context.hasOpenChange),
    );
    if (finish) view.completeNext = finish;
  }
  return view;
}

/**
 * The book's language by name, near the end of what the Manager reads. Its prompt says
 * "in the booklet language", and only the brief's short tag, thousands of characters
 * earlier, said which: an English book was asked its first question in Spanish (staging
 * 2026-12-26, run 322fef2d). Its next question copied that one from the answers kept here,
 * in Spanish again, so an earlier question's language is named as no example (run 69474e58).
 */
function languageView(tag: unknown) {
  if (typeof tag !== "string" || !tag) return {};
  let name = tag;
  try {
    name = new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;
  } catch {
    // Not a language tag this server knows: its own text still names it.
  }
  return {
    bookletLanguage: `${name}. Write every question, label and reason for the creator in ${name}, even when an earlier question shown here is in another language.`,
  };
}

function unacceptedView(context: Obj, index: Obj[]) {
  if (Array.isArray(context.unaccepted))
    return {
      unaccepted: context.unaccepted,
      unacceptedOmitted: count(context.unacceptedOmitted),
    };
  const unaccepted = index.flatMap((subject) =>
    (subject.artifacts ?? [])
      .filter(
        (artifact: Obj) =>
          typeof artifact.currentRevisionId === "string" &&
          artifact.currentRevisionId !== artifact.acceptedRevisionId,
      )
      .map((artifact: Obj) => ({
        artifactId: artifact.id,
        kind: artifact.kind,
        reason:
          artifact.acceptedRevisionId == null
            ? "never-accepted"
            : "newer-revision",
      })),
  );
  // Bounded as the app bounds it, with the same count of what was left out.
  return unaccepted.length
    ? {
        unaccepted: unaccepted.slice(0, 16),
        unacceptedOmitted: Math.max(0, unaccepted.length - 16),
      }
    : {};
}

const list = (value: unknown) => (Array.isArray(value) ? value : []);
const count = (value: unknown) => (typeof value === "number" ? value : 0);

/** Keys the Manager never sends or chooses with: the app fills or checks them. */
const hidden = (key: string) =>
  /(Hash|Binding|Document)$/.test(key) ||
  ["contentHash", "sha256", "fence", "requestKeys"].includes(key);

/** A copy without hashes, bindings and document handles, at any depth. */
export function strip<T>(value: T): T {
  if (Array.isArray(value)) return value.map(strip) as T;
  if (!isObj(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !hidden(key))
      .map(([key, entry]) => [key, strip(entry)]),
  ) as T;
}

function checkpointView(checkpoint: unknown, current: Map<string, string>) {
  if (!isObj(checkpoint)) return {};
  // K11, K12: a picture queue and its lanes are the app's own; the Manager reads only
  // `undrawn`.
  const {
    journal,
    pictures: _pictures,
    lanes: _lanes,
    laneUse: _laneUse,
    kept,
    ...rest
  } = checkpoint;
  void [_pictures, _lanes, _laneUse];
  return {
    ...strip(rest),
    // Which items the creator kept; their findings are for the reviewer.
    ...(Array.isArray(kept)
      ? {
          kept: kept
            .filter((k: Obj) => current.get(k?.artifactId) === k?.revisionId)
            .map((k: Obj) => k.artifactId),
        }
      : {}),
    // The journal's refs are call IDs or hashes the Manager never cites.
    journal: (Array.isArray(journal) ? journal : []).map((entry: Obj) =>
      isObj(entry) ? { action: entry.action, outcome: entry.outcome } : entry,
    ),
  };
}

function workView(row: Obj) {
  const view = strip(row);
  // The row's callId names it; its document handle repeats that.
  // correctionRootId stays: a correction's registration names it.
  delete view.document;
  if (isObj(row.preflight))
    view.preflight = {
      disposition: row.preflight.disposition,
      complete: row.preflight.complete,
    };
  return view;
}

/**
 * Whether a newer complete pass of the same words answered this review. Its findings no
 * longer stand: the pass is what lets the revision be accepted. Left in the list, the
 * Manager tried to rewrite the locked story over one and paused (#251, run ba77ae4b).
 * Text and plans only: a picture has two checks of one version, and a pass of one says
 * nothing about the other.
 */
function answered(row: Obj, newer: Obj[]): boolean {
  const targets = row.coverage?.targetIds;
  return (
    ["text", "specification"].includes(row.mode) &&
    row.disposition !== "pass" &&
    typeof row.targetHash === "string" &&
    Array.isArray(targets) &&
    newer.some(
      (later) =>
        later.complete === true &&
        later.disposition === "pass" &&
        later.mode === row.mode &&
        later.targetHash === row.targetHash &&
        Array.isArray(later.coverage?.targetIds) &&
        targets.every((id: unknown) => later.coverage.targetIds.includes(id)),
    )
  );
}

function assessmentView(row: Obj, current: Map<string, string>) {
  const targets = Array.isArray(row.coverage?.targetIds)
    ? row.coverage.targetIds
    : [];
  return {
    assessmentId: row.assessmentId,
    mode: row.mode,
    disposition: row.disposition,
    complete: row.complete,
    // What was reviewed, and whether that is still the current revision; the rest of the
    // sources are what it was made from.
    reviewed: (Array.isArray(row.sources) ? row.sources : [])
      .filter((s: Obj) => targets.includes(s.artifactId))
      .map((s: Obj) => ({
        artifactId: s.artifactId,
        revision:
          current.get(s.artifactId) === s.revisionId ? "current" : "older",
      })),
    targetIds: targets,
    findings: strip(row.findings ?? []),
    limitations: row.limitations ?? [],
  };
}
