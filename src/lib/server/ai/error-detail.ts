import "server-only";

import { ZodError } from "zod";
import { AppError } from "@/lib/auth-policy";

/**
 * A bounded description of why a worker attempt failed, safe to keep on the job and
 * show in diagnostics (#64): the error's class, its application or database code,
 * the paths and codes of schema issues and the first source frame. Never a message
 * or a value, which can carry a book's content or a credential.
 */
export function errorDetail(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 2 && current instanceof Error; depth++) {
    parts.push(describe(current));
    current = current.cause;
  }
  if (!parts.length) parts.push(typeof error);
  const frame = sourceFrame(error);
  if (frame) parts.push(`at ${frame}`);
  return parts.join("; ").slice(0, 300);
}

function describe(error: Error) {
  const name = safe(error.name || error.constructor?.name || "Error");
  if (error instanceof AppError) return `${name} ${safe(error.code)}`;
  if (error instanceof ZodError)
    return `${name} ${error.issues
      .slice(0, 3)
      .map(
        (issue) =>
          `${issue.path.map(pathPart).join(".") || "(root)"}:${safe(issue.code)}`,
      )
      .join(",")}`;
  const coded = error as Error & { code?: unknown; codeName?: unknown };
  const code =
    typeof coded.codeName === "string"
      ? coded.codeName
      : typeof coded.code === "number" || typeof coded.code === "string"
        ? String(coded.code)
        : "";
  return code ? `${name} ${safe(code)}` : name;
}

/** The first stack frame in the application's own source, as `src/…:line`. */
function sourceFrame(error: unknown) {
  if (!(error instanceof Error) || typeof error.stack !== "string") return null;
  for (const line of error.stack.split("\n").slice(1, 30)) {
    const match = /[\\/]((?:src|scripts)[\\/][^\s:()]+):(\d+)/.exec(line);
    if (match) return `${match[1].replaceAll("\\", "/")}:${match[2]}`;
  }
  return null;
}

/**
 * A schema path part: an index, or a field name the code defines. Keys that look like
 * data (with digits, dashes or dots, as a record keyed by an ID or slug has) are masked.
 */
function pathPart(part: PropertyKey) {
  if (typeof part === "number") return String(part);
  return typeof part === "string" && /^[A-Za-z_]{1,32}$/.test(part)
    ? part
    : "(key)";
}

/** Identifier-like text only; anything else becomes `?`. */
function safe(value: string) {
  return /^[A-Za-z0-9_.$-]{1,64}$/.test(value) ? value : "?";
}
