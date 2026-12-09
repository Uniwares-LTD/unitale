import "server-only";
import { diagnosticsConfig } from "./availability";
import { getConfig } from "../config";
import { rateConfig } from "../../config/rate-limits";
import { AppError } from "../../auth-policy";
import { project } from "../../project";
import { requireAdmin } from "../admin";
import { adminAuth } from "../firebase";
import { database } from "../mongo";
import { redis } from "../redis";
import { createGrant, listGrants, revokeGrant } from "./grants";
import type { DiagnosticsDependencies } from "./handler";
import { registry } from "./registry";

const scope = () =>
  `${project.slug}:${process.env.APP_ENV ?? "local"}:diagnostics`;
function requireEnabled() {
  if (!diagnosticsConfig().enabled)
    throw new AppError("NOT_FOUND", "Diagnostics is disabled.", 404);
}

export async function currentGrants() {
  requireEnabled();
  const session = await requireAdmin();
  return listGrants(database(), scope(), session.uid);
}
export async function issueGrant() {
  requireEnabled();
  const session = await requireAdmin();
  return {
    ...(await createGrant(database(), scope(), {
      uid: session.uid,
      email: session.email,
    })),
    endpoint: new URL("/api/diagnostics", getConfig().server.origin).href,
  };
}
export async function withdrawGrant(id: string) {
  requireEnabled();
  const session = await requireAdmin();
  return revokeGrant(database(), scope(), session.uid, id);
}

const notFound = (error: unknown) => {
  if ((error as { code?: string }).code === "auth/user-not-found") return null;
  throw error;
};
export function diagnosticsDependencies(): DiagnosticsDependencies {
  return {
    config: diagnosticsConfig(),
    db: database,
    scope: scope(),
    identity: {
      getUser: (uid) => adminAuth().getUser(uid).catch(notFound),
      getUserByEmail: (email) =>
        adminAuth().getUserByEmail(email).catch(notFound),
    },
    // Reported by runtime.status only; diagnostics itself does not need Redis.
    redisPing: async () => {
      const url = rateConfig(process.env).url;
      if (!url) throw new Error("unconfigured");
      await (
        await redis(url)
      )
        .withAbortSignal(AbortSignal.timeout(1500))
        .ping();
    },
    registry,
  };
}
