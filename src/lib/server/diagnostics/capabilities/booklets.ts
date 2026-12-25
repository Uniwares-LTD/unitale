import "server-only";
import { z } from "zod";
import { AppError } from "../../../auth-policy";
import { moduleEnabled } from "../../../project";
import { readAiModes } from "../../booklets/ai-modes";
import { readManagerModel } from "../../booklets/manager-model";
import { responsivenessReport } from "../../booklets/responsiveness";
import { dateInput, define, iso, type DiagnosticContext } from "../context";
import { readLimit } from "../../db-time";

const invalid = (message: string) => new AppError("INVALID_INPUT", message);

const reportInput = z.strictObject({ from: dateInput, to: dateInput });
export const responsivenessReportCapability = define({
  description:
    "Booklet round timings by row (#64): medians, worst times and rounds over target, with rounds that start a Run and cold rounds apart; the child-result fallback; each round's decisions, exchanges and node executions; and stopped steps by service and reason, retries after a stop, abandoned calls by how they ended with their tokens, and booklets with a step stopped twice. No content.",
  inputs: {
    from: "YYYY-MM-DD (inclusive)",
    to: "YYYY-MM-DD (inclusive), at most 31 days after from",
  },
  input: reportInput,
  async run(context: DiagnosticContext, input: z.infer<typeof reportInput>) {
    const from = new Date(`${input.from}T00:00:00Z`);
    const to = new Date(Date.parse(`${input.to}T00:00:00Z`) + 86_400_000);
    if (to <= from || to.getTime() - from.getTime() > 31 * 86_400_000)
      throw invalid("Choose a range of 1 to 31 days.");
    context.target({ resource: "responsivenessRounds" });
    return {
      enabled: moduleEnabled("booklets"),
      ...(await responsivenessReport(
        context.db,
        from,
        to,
        context.timeoutMS(),
      )),
    };
  },
});

const productionId = z.string().regex(/^[a-f0-9]{64}$/);
const inspectInput = z.strictObject({ productionId: productionId.optional() });
const LISTED_WORK = 200;
const MAX_RUNS = 1000;

/** The parts the go/no-go pass rule reads; identifiers, states and counts only. */
export const bookletsInspect = define({
  description:
    "Booklet configuration (#64): retry defaults of the current policies, the registered Manager's workflow version and the text and image AI modes; with a production, its lifecycle state, work rows by status and failure reason with their usage records and reference transport, usage and ledger counts and settlement state. No content.",
  inputs: { productionId: "optional booklet production ID (64 hex)" },
  input: inspectInput,
  async run(context: DiagnosticContext, input: z.infer<typeof inspectInput>) {
    if (!moduleEnabled("booklets")) return { enabled: false };
    const db = context.db;
    const timeoutMS = context.timeoutMS();
    const managers = await db
      .collection<{
        _id: string;
        revision: number;
        validated?: boolean;
        lifecycle?: string;
        definition?: { enabled?: boolean; workflowId?: string };
      }>("orchestrators")
      .find(
        {
          lifecycle: { $ne: "unregistered" },
          "definition.domainAdapter.id": "booklet",
          "definition.domainAdapter.version": "2",
        },
        {
          ...readLimit(timeoutMS),
          limit: 20,
          projection: {
            revision: 1,
            validated: 1,
            lifecycle: 1,
            "definition.enabled": 1,
          },
        },
      )
      .toArray();
    const policies = await db
      .collection<{
        _id: string;
        profileId: string;
        profileRevision: number;
        orchestratorId: string;
        configurationRevision: number;
        retryDefaults?: unknown;
        imageChecks?: unknown;
      }>("bookletWorkflowPolicies")
      .find(
        { orchestratorId: { $in: managers.map((m) => m._id) } },
        {
          ...readLimit(timeoutMS),
          limit: 50,
          sort: { profileId: 1, profileRevision: -1 },
          projection: {
            profileId: 1,
            profileRevision: 1,
            orchestratorId: 1,
            configurationRevision: 1,
            retryDefaults: 1,
            imageChecks: 1,
          },
        },
      )
      .toArray();
    const modes = await readAiModes(db).catch(() => null);
    const managerModel = await readManagerModel(db).catch(() => null);
    const global = {
      managers: managers.map((m) => ({
        orchestratorId: m._id,
        workflowRevision: m.revision,
        validated: !!m.validated,
        enabled: !!m.definition?.enabled,
        lifecycle: m.lifecycle ?? null,
      })),
      policies: policies.map((p) => ({
        profileId: p.profileId,
        profileRevision: p.profileRevision,
        orchestratorId: p.orchestratorId,
        configurationRevision: p.configurationRevision,
        current: managers.some(
          (m) =>
            m._id === p.orchestratorId &&
            m.revision === p.configurationRevision,
        ),
        retryDefaults: retryCounts(p.retryDefaults),
        // D5: missing means one check; anything else stored is reported as invalid.
        imageChecks: imageChecksOf(p.imageChecks),
      })),
      aiModes: modes
        ? {
            text: modes.modes?.text ?? null,
            image: modes.modes?.image ?? null,
            reason: modes.reason,
          }
        : null,
      managerModel,
    };
    if (!input.productionId) {
      context.target({ resource: "booklets" });
      return { enabled: true, ...global };
    }
    const production = await db
      .collection<{
        _id: string;
        ownerId: string;
        orderId: string;
        lifecycleState: string;
        documentVersion?: number;
        retryPolicy?: unknown;
        imageChecks?: unknown;
        discardedImages?: unknown;
        createdAt?: Date;
        updatedAt?: Date;
      }>("bookletProductions")
      .findOne(
        { _id: input.productionId },
        {
          ...readLimit(timeoutMS),
          projection: {
            ownerId: 1,
            orderId: 1,
            lifecycleState: 1,
            documentVersion: 1,
            retryPolicy: 1,
            imageChecks: 1,
            discardedImages: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      );
    context.target({
      resource: "bookletProduction",
      id: input.productionId,
      accountUid: production?.ownerId,
    });
    if (!production) return { enabled: true, ...global, production: null };
    const uid = production.ownerId;
    const workScope = { ownerId: uid, productionId: production._id };
    const [work, statuses, jobs, order, charges, workflows] = await Promise.all(
      [
        db
          .collection<{
            callId: string;
            runId?: string;
            category: string;
            service: string;
            operation: string;
            status: string;
            failureReason?: string;
            retryOrdinal?: number;
            resultObservation?: { executionId: string };
            requestPayload?: {
              references?: { nativeFileId?: string; url?: string }[];
            };
            createdAt?: Date;
          }>("bookletWork")
          // The newest rows are listed; the status counts below cover every row.
          .find(workScope, {
            ...readLimit(timeoutMS),
            sort: { createdAt: -1 },
            limit: LISTED_WORK,
            projection: {
              callId: 1,
              runId: 1,
              category: 1,
              service: 1,
              operation: 1,
              status: 1,
              failureReason: 1,
              retryOrdinal: 1,
              "resultObservation.executionId": 1,
              "requestPayload.references.nativeFileId": 1,
              "requestPayload.references.url": 1,
              createdAt: 1,
            },
          })
          .toArray(),
        db
          .collection("bookletWork")
          .aggregate<{
            _id: { status: string; failureReason: string | null };
            rows: number;
          }>(
            [
              { $match: workScope },
              {
                $group: {
                  _id: {
                    status: "$status",
                    failureReason: { $ifNull: ["$failureReason", null] },
                  },
                  rows: { $sum: 1 },
                },
              },
              { $sort: { rows: -1 } },
              { $limit: 200 },
            ],
            readLimit(timeoutMS),
          )
          .toArray(),
        db
          .collection<{ _id: string; status: string; createdAt: Date }>(
            "aiJobs",
          )
          .find(
            {
              uid,
              "run.target.adapter": "booklet",
              "run.target.id": production._id,
            },
            {
              ...readLimit(timeoutMS),
              sort: { createdAt: -1 },
              limit: MAX_RUNS + 1,
              projection: { status: 1, createdAt: 1 },
            },
          )
          .toArray(),
        db
          .collection<{
            _id: string;
            value?: {
              state?: string;
              chargedCredits?: number;
              refundedCredits?: number;
            };
          }>("consumptionOrders")
          .findOne(
            { _id: production.orderId },
            {
              ...readLimit(timeoutMS),
              projection: {
                "value.state": 1,
                "value.chargedCredits": 1,
                "value.refundedCredits": 1,
              },
            },
          ),
        db
          .collection<{
            _id: string;
            kind: string;
            ledgerId?: string;
            refunded?: number;
          }>("consumptionCharges")
          .find(
            { orderId: production.orderId, uid },
            {
              ...readLimit(timeoutMS),
              limit: 100,
              projection: { kind: 1, ledgerId: 1, refunded: 1 },
            },
          )
          .toArray(),
        db
          .collection<{ _id: string; state: string; outcome?: string }>(
            "consumptionWorkflows",
          )
          .find(
            { orderId: production.orderId, uid },
            {
              ...readLimit(timeoutMS),
              limit: 200,
              projection: { state: 1, outcome: 1 },
            },
          )
          .toArray(),
      ],
    );
    const runsTruncated = jobs.length > MAX_RUNS;
    if (runsTruncated) jobs.length = MAX_RUNS;
    const jobIds = jobs.map((j) => j._id);
    const [usage, nodeUsage, ledger] = await Promise.all([
      db
        .collection("aiUsage")
        .countDocuments({ uid, jobId: { $in: jobIds } }, readLimit(timeoutMS)),
      db
        .collection<{ jobId: string; id: string }>("aiUsage")
        .find(
          {
            uid,
            jobId: { $in: jobIds },
            scope: "node",
            id: {
              $in: work.flatMap((w) => w.resultObservation?.executionId ?? []),
            },
          },
          { ...readLimit(timeoutMS), projection: { jobId: 1, id: 1 } },
        )
        .toArray(),
      db.collection("creditLedger").countDocuments(
        {
          uid,
          $or: [
            { reference: production.orderId },
            {
              _id: {
                $in: charges.flatMap((c) => (c.ledgerId ? [c.ledgerId] : [])),
              } as never,
            },
          ],
        },
        readLimit(timeoutMS),
      ),
    ]);
    const used = new Set(nodeUsage.map((u) => `${u.jobId}|${u.id}`));
    const count = (values: string[]) =>
      Object.fromEntries(
        [...new Set(values)].map((v) => [
          v,
          values.filter((x) => x === v).length,
        ]),
      );
    return {
      enabled: true,
      ...global,
      production: {
        productionId: production._id,
        accountUid: uid,
        documentVersion: production.documentVersion ?? 1,
        lifecycleState: production.lifecycleState,
        retryPolicy: retryCounts(production.retryPolicy),
        imageChecks: imageChecksOf(production.imageChecks),
        discardedImages:
          typeof production.discardedImages === "number"
            ? production.discardedImages
            : 0,
        createdAt: iso(production.createdAt),
        updatedAt: iso(production.updatedAt),
        work: {
          total: statuses.reduce((sum, group) => sum + group.rows, 0),
          byStatus: statuses.map((group) => ({
            status: group._id.status,
            failureReason: group._id.failureReason,
            rows: group.rows,
          })),
          // The newest rows, oldest first.
          rows: [...work].reverse().map((w) => {
            const refs = w.requestPayload?.references ?? [];
            return {
              callId: w.callId,
              category: w.category,
              service: w.service,
              operation: w.operation,
              status: w.status,
              failureReason: w.failureReason ?? null,
              retryOrdinal: w.retryOrdinal ?? 0,
              createdAt: iso(w.createdAt),
              usageRecord:
                !!w.runId &&
                !!w.resultObservation &&
                used.has(`${w.runId}|${w.resultObservation.executionId}`),
              // How the references travelled: as stored image files or as URLs.
              references: {
                count: refs.length,
                files: refs.filter((r) => r.nativeFileId).length,
                locators: refs.filter((r) => r.url).length,
              },
            };
          }),
        },
        // Usage records of the newest 1000 Runs when `runsTruncated`.
        usageRecords: usage,
        ledgerEntries: ledger,
        settlement: {
          order: order?.value
            ? {
                state: order.value.state ?? null,
                chargedCredits: order.value.chargedCredits ?? null,
                refundedCredits: order.value.refundedCredits ?? null,
              }
            : null,
          charges: charges.map((c) => ({
            kind: c.kind,
            ledgerEntry: !!c.ledgerId,
            refunded: c.refunded ?? 0,
          })),
          workflows: count(
            workflows.map((w) => `${w.state}:${w.outcome ?? "-"}`),
          ),
          runs: count(jobs.map((j) => j.status)),
          runsTruncated,
        },
      },
    };
  },
});

// Retry defaults are three counts; anything else is reported as unreadable.
function retryCounts(value: unknown) {
  const parsed = z
    .object({
      paidLlm: z.number().int().nonnegative(),
      paidImage: z.number().int().nonnegative(),
      nonPaid: z.number().int().nonnegative(),
    })
    .safeParse(value);
  return parsed.success ? parsed.data : null;
}

// The number of image checks: 1 or 2, missing as 1, anything else as "invalid".
function imageChecksOf(value: unknown) {
  return value === undefined
    ? 1
    : value === 1 || value === 2
      ? value
      : "invalid";
}
