// Refusal classes for the staging scripts (#64, P3). Pure functions plus the one read
// both `refusal-scan.mjs` and `scripts/staging/journey.mjs` use: the Manager's runs and
// their `exchange` node replies from the Dify console API (read-only).
import { api, MANAGER_APP } from "./dify.mjs";

/**
 * The audit's classes ("Baseline from staging" in model-values.md), in the order the
 * rules below are tried, so a text that fits two classes gets the first.
 */
export const REFUSAL_CLASSES = [
  "state",
  "copied",
  "known-set",
  "identity",
  "shape",
  "other",
];
/** Names as the audit's table gives them. */
export const CLASS_LABELS = {
  shape: "Shape of the request",
  "known-set": "3. Known-set choice",
  identity: "1. System identity",
  copied: "2. Copied content",
  state: "State already reached",
  other: "Other",
};

// Simple rules on the refusal text, tried in order; the first match wins.
//   state      the request was fine but the thing was already done or is blocked now
//   copied     a copy or quote that differs from the stored text
//   known-set  a value outside the allowed set (operation, kind, page role, action)
//   identity   a revision, hash, call or record that does not match or is not found
//   shape      a missing, mistyped or unreadable field
//   other      anything else
const RULES = [
  [
    "state",
    /already (indexed|exists?|accepted|retained|recorded|done)|exhausted|currently blocked|backoff pending|nothing (left )?to /i,
  ],
  [
    "copied",
    /\b(verbatim|copied|copy|quote|quoted|added words|differs? from the stored)\b/i,
  ],
  [
    "known-set",
    /unsupported|choose one of|one of the allowed|expected one of|invalid option|invalid enum|not a (valid|known) |pagerole|unknown (action|operation|service|kind)/i,
  ],
  [
    "identity",
    /revisionid|contenthash|identity mismatch|hash|not found|mismatch|does not match|differs? from|callid|unknown (artifact|revision|call|subject)/i,
  ],
  [
    "shape",
    /required|missing|malformed|invalid input|expected (object|string|array|number|boolean)|must be (a|an|one) |unrecognized key|received|cannot read|too (small|big|long)|must (hold|have|cite)|does not fit/i,
  ],
];

/** The class of one refusal from its reason text. */
export function classifyRefusal(reason) {
  const text = String(reason ?? "");
  for (const [name, pattern] of RULES) if (pattern.test(text)) return name;
  return "other";
}

/** Counts per class, every class present. */
export function countByClass(reasons) {
  const counts = Object.fromEntries(REFUSAL_CLASSES.map((name) => [name, 0]));
  for (const reason of reasons) counts[classifyRefusal(reason)]++;
  return counts;
}

/** `shape 3, known-set 1, ...` for the classes that occurred; `none` otherwise. */
export function formatCounts(counts) {
  const parts = REFUSAL_CLASSES.filter((name) => counts[name]).map(
    (name) => `${name} ${counts[name]}`,
  );
  return parts.length ? parts.join(", ") : "none";
}

/** The middle value of a list of numbers (mean of the middle two), or null. */
export function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The Manager's app-triggered runs created at or after `since` (epoch seconds), each
 * with its exchange nodes' count, elapsed seconds and refusals.
 */
export async function scanRuns(since = 0) {
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const listed = await api(
      `/apps/${MANAGER_APP}/workflow-runs?page=${page}&limit=100&triggered_from=app-run`,
    );
    runs.push(...(listed.data ?? []).filter((run) => run.created_at >= since));
    if (!listed.has_more) break;
  }
  const rows = [];
  for (const run of runs) {
    const nodes = (
      await api(`/apps/${MANAGER_APP}/workflow-runs/${run.id}/node-executions`)
    ).data;
    const exchanges = (nodes ?? []).filter((n) => n.title === "exchange");
    rows.push({
      runId: run.id,
      createdAt: run.created_at,
      status: run.status,
      exchanges: exchanges.length,
      elapsed: exchanges.map((n) => n.elapsed_time),
      refusals: exchanges
        .filter((n) => n.outputs?.refusal)
        .map((n) => ({
          index: n.index,
          action: n.outputs.refusal.action,
          reason: String(n.outputs.refusal.reason ?? "").slice(0, 500),
        })),
    });
  }
  return rows;
}

/** The `code` of a Manager run's `booklet_result` output (the pause or finish code), or null. */
export async function finalCode(runId) {
  const run = await api(`/apps/${MANAGER_APP}/workflow-runs/${runId}`);
  const raw = run.outputs?.booklet_result;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return typeof parsed?.code === "string" ? parsed.code : null;
  } catch {
    return null;
  }
}
