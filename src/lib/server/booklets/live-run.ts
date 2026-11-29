import "server-only";
import type { AiJob } from "../ai/jobs";

/**
 * Job statuses a live Manager Run can have. Between bounded stream attempts
 * the worker marks a dispatched job "unknown" until its next poll, while the
 * Dify run keeps executing. MCP calls from that run stay authorized, as
 * `authorizedRun` already allows.
 */
export const liveManagerStatuses = ["running", "paused", "unknown"] as const;

/**
 * A Manager Run is live when its provider run is known and was last observed
 * running or paused. "unknown" without that evidence (for example an uncertain
 * dispatch) is not live, so booklet writes stay refused.
 */
export function isLiveManagerJob(
  job: Pick<AiJob, "status" | "runId" | "execution">,
) {
  if (!job.runId) return false;
  if (!(liveManagerStatuses as readonly string[]).includes(job.status))
    return false;
  if (job.status === "unknown" && !job.execution) return false;
  return !job.execution || ["running", "paused"].includes(job.execution.status);
}
