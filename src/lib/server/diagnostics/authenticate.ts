import "server-only";
import type { Db } from "mongodb";
import { AppError } from "../../auth-policy";
import { findGrant, touchGrant } from "./grants";

export type DiagnosticOperator = {
  grantId: string;
  uid: string;
};

// One generic failure avoids revealing which check rejected a credential.
const denied = () =>
  new AppError("DIAGNOSTIC_UNAUTHORIZED", "Diagnostic access denied.", 401);
const credentialPattern = /^Bearer ([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export function parseCredential(header: string | null) {
  const match = credentialPattern.exec(header ?? "");
  if (!match) return null;
  const secret = Buffer.from(match[2], "base64url");
  if (secret.length !== 32) return null;
  return { grantId: match[1], secret };
}

/**
 * A grant is valid until revoked (#91): only the stored grant is checked, not
 * the issuer's session, role or Firebase account.
 */
export async function authenticateOperator(
  header: string | null,
  { db, scope, now = Date.now }: { db: Db; scope: string; now?: () => number },
): Promise<DiagnosticOperator> {
  const credential = parseCredential(header);
  if (!credential) throw denied();
  let grant;
  try {
    grant = await findGrant(db, scope, credential.grantId, credential.secret);
  } catch {
    throw new AppError(
      "DIAGNOSTICS_UNAVAILABLE",
      "Diagnostic access cannot be verified right now.",
      503,
    );
  }
  if (!grant) throw denied();
  await touchGrant(db, grant, new Date(now()));
  return { grantId: grant.id, uid: grant.issuerUid };
}
