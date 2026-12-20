import "server-only";
import type { Db } from "mongodb";
import { database } from "../mongo";
import { extensionProductTypes } from "../extensions";
import { moduleEnabled } from "../../project";
import { serverExtensions } from "../../../project/server";
import { bookletApplication } from "./application";

/** The facade for a verified request session; the actor never comes from input. */
export function requestBookletApplication(session: {
  uid: string;
  auth_time: number;
}) {
  return bookletApplication(
    database(),
    { uid: session.uid, authTime: session.auth_time },
    { types: extensionProductTypes(serverExtensions, moduleEnabled) },
  );
}

/**
 * The facade for a Run's own actor, for the worker (#64, K8): the uid and sign-in time the
 * Run was admitted with, checked against the account like a request's session.
 */
export function workerBookletApplication(
  db: Db,
  actor: { uid: string; authTime: number },
) {
  return bookletApplication(db, actor, {
    types: extensionProductTypes(serverExtensions, moduleEnabled),
  });
}
