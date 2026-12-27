/**
 * Work made from an older version of other work (staging 2026-12-21: a story change
 * revised the concept and outline, the cast and text made from the old outline stayed, and
 * pages, pictures and the manifest were built on them until completion refused the book).
 *
 * A revision is made from older work when it cites another artifact of this production
 * that has an accepted revision, at a revision that is neither that accepted one nor the
 * artifact's current revision. Its
 * own earlier revisions are lineage, as completion treats them, and a source outside the
 * production (a predecessor's revision reused by a new paid version) is not checked.
 * A citation of an artifact never accepted is not flagged here; completion names it as a
 * dependency to accept, or to revise from when it is not the current revision either.
 * Only direct sources count: the guards refuse building on such work, so the next
 * layer shows once this one is revised.
 * Work in a locked stage is kept as it is, so it is never flagged (#309, owner decision
 * 2026-12-23); completion accepts the older versions that accepted work there cites.
 */

export type CitedSource = { artifactId: string; revisionId: string };

type Indexed = {
  stageLocks?: StageLocks | null;
  subjects: {
    kind: string;
    artifacts: {
      id: string;
      kind: string;
      currentRevisionId?: string | null;
      acceptedRevisionId?: string | null;
    }[];
  }[];
};

/**
 * The R06 revision category a creative target belongs to, and the stage flags the
 * lock checks use: one rule for the charge scope and for ending it (requestHuman).
 */
export function revisionCategoryOf(
  subject: { kind: string },
  artifact: { kind: string },
) {
  const story = [
    "concept",
    "outline",
    "manuscript",
    "roster",
    "description",
  ].includes(artifact.kind);
  const style = artifact.kind === "style" || subject.kind === "style-sample";
  const reference =
    ["character", "location"].includes(subject.kind) &&
    ["image-spec", "reference"].includes(artifact.kind);
  const category = style
    ? "style"
    : reference
      ? "reference"
      : subject.kind === "page"
        ? "page"
        : "story";
  return { story, style, reference, category };
}

type StageLocks = { story?: unknown; style?: unknown; references?: unknown };

/** Whether the artifact's own stage is locked. Layouts, manifests and pages have none. */
export function stageLocked(
  stageLocks: StageLocks | null | undefined,
  subject: { kind: string },
  artifact: { kind: string },
) {
  const { story, style, reference } = revisionCategoryOf(subject, artifact);
  return Boolean(
    (story && stageLocks?.story) ||
    (style && stageLocks?.style) ||
    (reference && stageLocks?.references),
  );
}

/**
 * The artifacts `revision` cites at an older revision, in citation order; none when the
 * stage of its own artifact is locked.
 */
export function madeFromOlder(
  production: Indexed,
  revision: { artifactId: string; sources?: CitedSource[] },
): string[] {
  const artifacts = new Map(
    production.subjects.flatMap((subject) =>
      subject.artifacts.map((artifact) => [artifact.id, artifact] as const),
    ),
  );
  const subject = production.subjects.find((s) =>
    s.artifacts.some((a) => a.id === revision.artifactId),
  );
  const own = artifacts.get(revision.artifactId);
  if (subject && own && stageLocked(production.stageLocks, subject, own))
    return [];
  const older: string[] = [];
  for (const source of revision.sources ?? []) {
    if (source.artifactId === revision.artifactId) continue;
    const artifact = artifacts.get(source.artifactId);
    // Only an accepted newer version makes it older: an artifact never accepted is an
    // unaccepted dependency instead, which completion names.
    if (
      artifact?.acceptedRevisionId &&
      source.revisionId !== artifact.acceptedRevisionId &&
      source.revisionId !== artifact.currentRevisionId &&
      !older.includes(source.artifactId)
    )
      older.push(source.artifactId);
  }
  return older;
}

/** The refusal for work that would be built on, or is, work made from older work. */
export function reviseFirst(artifactId: string, older: string[]) {
  const from = older.map((id) => `an earlier ${id}`).join(" and ");
  return `Revise ${artifactId} first: it was made from ${from}. Then send this again.`;
}

/** Artifact kinds in the order they are made: the step that remakes one reads earlier ones. */
const reviseOrder = [
  "concept",
  "outline",
  // Before the manuscript, so its names are in step ahead of the rewrite (#251).
  "roster",
  "description",
  "manuscript",
  "style",
  "image-spec",
  "reference",
  "book-layout",
  "page-spec",
  "page-image",
  "book-manifest",
];

/**
 * The refusal while work made from older work remains: one revision to send now (the first,
 * in book order, not made from other flagged work), then the rest. Naming them all at once
 * led the Manager to batch every revision in one decision (replay 2026-12-21).
 */
export function reviseAll(
  older: Map<string, string[]>,
  kinds?: ReadonlyMap<string, string>,
) {
  const names = [...older.keys()];
  const ready = names.filter(
    (id) => !older.get(id)!.some((from) => older.has(from)),
  );
  // Several can be ready at once: go in the order each step reads the others, or the
  // dispatch asks for a different one than this names. After a changed concept the outline
  // and the roster were both ready; the roster was named, a cast reads the outline, and the
  // book paused between the two (#251, staging 2026-12-26, run 8cf8575b).
  const rank = (id: string) => {
    const at = reviseOrder.indexOf(kinds?.get(id) ?? "");
    return at < 0 ? reviseOrder.length : at;
  };
  const next = [...ready].sort((a, b) => rank(a) - rank(b))[0] ?? names[0];
  const rest = names.filter((id) => id !== next);
  const after = rest.length
    ? ` Still to revise after it, one per decision: ${rest.slice(0, 5).join(", ")}${rest.length > 5 ? " and more listed madeFromOlder" : ""}.`
    : "";
  const from = older
    .get(next)!
    .map((id) => `an earlier ${id}`)
    .join(" and ");
  // A reconcile step reads the manuscript, so while that is old too it would be refused.
  const how =
    kinds?.get(next) === "description" &&
    rest.some((id) => kinds?.get(id) === "manuscript")
      ? ", with story-planner cast for a character or locations for a place"
      : "";
  return `Revise ${next} first (intent revise${how}): it was made from ${from}. Nothing else is built or reviewed until then.${after}`;
}

type Reviewed = {
  manifestRevisionId?: unknown;
  required?: Record<string, unknown>;
  covered?: Record<string, unknown>;
};

function manifestFullyReviewed(
  manifest:
    | { currentRevisionId?: unknown; acceptedRevisionId?: unknown }
    | null
    | undefined,
  review: Reviewed | null | undefined,
): boolean {
  return (
    typeof manifest?.currentRevisionId === "string" &&
    manifest.acceptedRevisionId === manifest.currentRevisionId &&
    review?.manifestRevisionId === manifest.currentRevisionId &&
    Number(review.required?.pages) > 0 &&
    ["pages", "originals", "comparisons"].every(
      (k) => review.covered?.[k] === review.required?.[k],
    )
  );
}

/**
 * What to do once the page list is accepted and its review covers the whole book, while
 * saved work is still not accepted: review that work, not the book again (#251, Book A,
 * staging 2026-12-22: the Manager was given the unaccepted list, reviewed the accepted
 * manifest again, read a null acceptanceReview and paused). Null in every other state.
 */
export function acceptNext(
  manifest:
    | { currentRevisionId?: unknown; acceptedRevisionId?: unknown }
    | null
    | undefined,
  review: Reviewed | null | undefined,
  unaccepted: { artifactId: string; kind: string }[],
): string | null {
  const [next, ...rest] = unaccepted;
  if (!manifestFullyReviewed(manifest, review) || !next) return null;
  const operation = ["reference", "page-image"].includes(next.kind)
    ? "image"
    : ["image-spec", "book-layout", "page-spec"].includes(next.kind)
      ? "specification"
      : "text";
  const after = rest.length
    ? " Then the rest listed in unaccepted, one at a time."
    : "";
  return `Review ${next.artifactId} next, then record_acceptance of it: it is saved but not accepted, and the book cannot complete without it. Use quality-reviewer, operation ${operation}, items [{"input":{"targetIds":["${next.artifactId}"]}}]. A stage lock allows this. If that review already ran and confirmed findings, correct them first (intent revise). The page list is already accepted and fully reviewed: do not review it again.${after}`;
}

/**
 * What to do once the page list and every saved artifact are accepted and the whole-book
 * review covers every page, original and comparison: finish cleanly instead of pausing on
 * a null acceptanceReview (#251, Book A, staging 2026-12-23: after accepting
 * moon-description, the Manager saw acceptanceReview null and paused; the next Continue
 * only called complete). Null whenever anything remains unaccepted or unreviewed.
 */
export function completeNext(
  manifest:
    | { currentRevisionId?: unknown; acceptedRevisionId?: unknown }
    | null
    | undefined,
  review: Reviewed | null | undefined,
  unaccepted: readonly unknown[],
  unacceptedOmitted = 0,
  currentManifestRevisionId: string | null | undefined = null,
  hasOpenChange = false,
): string | null {
  if (
    !manifestFullyReviewed(manifest, review) ||
    unaccepted.length > 0 ||
    unacceptedOmitted > 0 ||
    // Never tell the Manager to complete while a creator change is open (first-time
    // book, reopened book, or second change): completing could drop the change.
    hasOpenChange ||
    (currentManifestRevisionId != null &&
      manifest?.acceptedRevisionId === currentManifestRevisionId)
  )
    return null;
  return "Every part and the page list are accepted and fully reviewed: call complete now. Do not review the page list or call record_acceptance again.";
}

/**
 * One-shot re-review hint for a page-spec whose last review returned `repair` before
 * the reviewer was told the manuscript is locked (#251, Book C).
 */
export function reviewLockedPage(artifactId: string): string {
  return `Review ${artifactId} again before correcting it: its last review did not know the manuscript is locked. Use quality-reviewer, operation specification, items [{"input":{"targetIds":["${artifactId}"]}}], with a new callId. If it passes, call record_acceptance. If it confirms a defect, correct that defect.`;
}
