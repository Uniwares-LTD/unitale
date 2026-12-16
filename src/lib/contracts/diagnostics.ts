import { z } from "zod";

// Content capabilities return stored user content; every grant permits all.
export const diagnosticCapabilities = {
  "capabilities.list": "metadata",
  "runtime.status": "metadata",
  "data-operations.status": "metadata",
  "workers.status": "metadata",
  "configuration.check": "metadata",
  "reports.search": "metadata",
  "reports.get": "metadata",
  "run.search": "metadata",
  "run.get": "metadata",
  "run.events": "metadata",
  "run.diagnose": "metadata",
  "run.content": "content",
  "account.search": "metadata",
  "account.get": "metadata",
  "credits.get": "metadata",
  "credits.ledger": "metadata",
  "credits.holds": "metadata",
  "payments.search": "metadata",
  "payments.get": "metadata",
  "file.search": "metadata",
  "file.get": "metadata",
  "artifact.search": "metadata",
  "artifact.get": "metadata",
  "artifact.revisions": "metadata",
  "artifact.content": "content",
  "notifications.search": "metadata",
  "notifications.get": "metadata",
  "orchestrator.search": "metadata",
  "orchestrator.get": "metadata",
  "persona.search": "metadata",
  "persona.get": "metadata",
  "settings.get": "metadata",
  "responsiveness.report": "metadata",
  "booklets.inspect": "metadata",
} as const satisfies Record<string, "metadata" | "content">;
export type DiagnosticCapability = keyof typeof diagnosticCapabilities;
export const diagnosticCapabilityNames = Object.keys(
  diagnosticCapabilities,
) as DiagnosticCapability[];
export const diagnosticCapabilitySchema = z.enum(
  diagnosticCapabilityNames as [
    DiagnosticCapability,
    ...DiagnosticCapability[],
  ],
);

// One permanent, full-access grant per issuing administrator (#91). It is
// valid until revoked; creating another replaces the issuer's previous grant.
export const grantIdPattern = /^[A-Za-z0-9_-]{22}$/;
export const grantRevokeSchema = z.strictObject({
  id: z.string().regex(grantIdPattern),
});
export const grantViewSchema = z.strictObject({
  id: z.string(),
  issuerUid: z.string(),
  issuerEmail: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  mine: z.boolean(),
});
export const grantCreatedSchema = z.strictObject({
  id: z.string(),
  createdAt: z.iso.datetime(),
  credential: z.string().regex(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/),
  endpoint: z.url(),
});
export type GrantCreated = z.infer<typeof grantCreatedSchema>;
export type GrantView = z.infer<typeof grantViewSchema>;
export const grantListSchema = z.strictObject({
  grants: z.array(grantViewSchema),
});
export const diagnosticRequestSchema = z.strictObject({
  capability: z.string().max(64),
  payload: z.record(z.string(), z.unknown()),
});
