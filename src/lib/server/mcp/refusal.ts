import "server-only";
import { ZodError } from "zod";
import { AppError } from "../../auth-policy";

/** A safe refusal message for the calling workflow: application conflict and
 * validation messages are fixed text, and Zod issues name paths, not values. */
export function refusalReason(error: unknown, input: unknown) {
  let reason = "";
  if (error instanceof AppError && [400, 404, 409, 422].includes(error.status))
    reason = error.message;
  else if (error instanceof ZodError)
    reason = error.issues
      .slice(0, 5)
      .map(
        (issue) =>
          (issue.path.length ? issue.path.join(".") + ": " : "") +
          issue.message,
      )
      .join("; ");
  reason = reason.replace(/\s+/g, " ").trim().slice(0, 500);
  const context =
    input && typeof input === "object" && "runContext" in input
      ? String((input as { runContext: unknown }).runContext)
      : "";
  return context && reason.includes(context) ? "" : reason;
}
