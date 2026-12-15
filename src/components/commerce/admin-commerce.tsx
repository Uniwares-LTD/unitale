"use client";
import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  SchemaFields,
  SchemaSections,
  initialValue,
  openInvalidSection,
  parseSchemaNumber,
  type FormSchema,
} from "./schema-fields";
import { RecordSummary } from "./record-summary";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { commerceAdminView } from "@/lib/server/commerce/admin";
import { SubmitButton } from "@/components/page-patterns";
import { useLeaveGuard } from "@/components/leave-guard";
import type { SaveResult } from "@/lib/design-helpers";
import { DateLabel } from "@/components/localized-value";
import { formatMinorUnits } from "@/lib/admin-labels";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
type View = Awaited<ReturnType<typeof commerceAdminView>>;
const responseSchema = z.record(z.string(), z.unknown());
type Row = Record<string, unknown>;
const at = (value: unknown, ...path: string[]) =>
  path.reduce<unknown>(
    (v, key) => (v && typeof v === "object" ? (v as Row)[key] : undefined),
    value,
  );
const text = (v: unknown) =>
  typeof v === "string" || typeof v === "number" ? v : undefined;
const money = (price: unknown) =>
  formatMinorUnits(at(price, "amountMinor"), at(price, "currency"));
const idFields = new Set(["Order ID", "Checkout ID", "Catalog entry"]);
const credits = (n: number) => `${n} credit${n === 1 ? "" : "s"}`;
// The few useful values of a listed record; the full record opens from Details.
function rowDetails(section: string, row: Row): [string, ReactNode][] {
  const date = (v: unknown) =>
    typeof v === "string" && !Number.isNaN(Date.parse(v)) ? (
      <>
        <DateLabel value={v} utc /> UTC
      </>
    ) : undefined;
  const fields: [string, ReactNode][] =
    section === "orders"
      ? [
          ["Order ID", text(at(row, "orderId"))],
          ["Charge kind", text(at(row, "kind"))],
        ]
      : section === "subscriptions"
        ? [
            ["Checkout ID", text(at(row, "checkoutId"))],
            ["Offer", text(at(row, "terms", "label"))],
            ["Price", money(at(row, "terms", "price"))],
            ["Store", text(at(row, "terms", "channel"))],
            ["Period end", date(row.periodEnd)],
            [
              "Cancels at period end",
              typeof row.cancelAtPeriodEnd === "boolean"
                ? row.cancelAtPeriodEnd
                  ? "Yes"
                  : "No"
                : undefined,
            ],
            ["Next offer", text(at(row, "nextTerms", "label"))],
          ]
        : section === "catalogs"
          ? [
              ["Kind", text(at(row, "draft", "kind"))],
              ["Offer name", text(at(row, "draft", "terms", "label"))],
              ["Credits", text(at(row, "draft", "terms", "credits"))],
              ["Price", money(at(row, "draft", "terms", "price"))],
              ["Store", text(at(row, "draft", "terms", "channel"))],
            ]
          : [
              ["Catalog entry", text(at(row, "subjectId"))],
              ["Provider change", text(at(row, "input", "kind"))],
              ["Created", date(row.createdAt)],
            ];
  return fields.filter(([, v]) => v !== undefined && v !== "");
}
const sections = [
  "catalogs",
  "subscriptions",
  "orders",
  "publications",
] as const;
type Section = (typeof sections)[number];
export function AdminCommerce({
  initial,
  initialUid = "",
}: {
  initial: View;
  initialUid?: string;
}) {
  const [view, setView] = useState(initial);
  const [definition, setDefinition] = useState<unknown>(null);
  const draftForm = useRef<HTMLFormElement>(null);
  const [baseline, setBaseline] = useState("");
  const [expected, setExpected] = useState(0);
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [providerDraft, setProviderDraft] = useState<unknown>(null);
  const [providerPreview, setProviderPreview] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // Each section keeps its own account filter; the URL's UID belongs to the opened section.
  const [uids, setUids] = useState<Partial<Record<Section, string>>>({
    [initial.section]: initialUid,
  });
  const uid = uids[view.section as Section] ?? "";
  const [details, setDetails] = useState<Row | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(
    null,
  );
  const [refund, setRefund] = useState<{
    chargeId: string;
    uid: string;
    amount: number | "";
    reason: string;
    key: string;
  } | null>(null);
  const [confirmRefund, setConfirmRefund] = useState(false);
  const reviewRefund = useRef<HTMLButtonElement>(null);
  const [onInvalid] = useState(openInvalidSection);
  const load = async (section = view.section, after?: string) => {
    const filter = uids[section as Section] ?? "";
    const result = await api(
      "/api/admin/commerce?" +
        new URLSearchParams({
          section,
          ...(after ? { after } : {}),
          ...(filter ? { uid: filter } : {}),
        }),
      z.unknown(),
    );
    setView(result as View);
    // Reload keeps the open section and its filter.
    window.history.replaceState(
      null,
      "",
      "?" +
        new URLSearchParams({ section, ...(filter ? { uid: filter } : {}) }),
    );
  };
  const run = async (
    command: unknown,
    next?: (result: Record<string, unknown>) => void,
  ): Promise<SaveResult> => {
    if (busy) return "failed";
    setBusy(true);
    setMessage("");
    let committed = false;
    try {
      const result = await api("/api/admin/commerce", responseSchema, {
        method: "POST",
        body: command,
      });
      committed = true;
      next?.(result);
      setMessage("Saved and verified by the server.");
      await load();
      return "saved";
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Request failed. Retry the same action to reconcile its outcome.",
      );
      if (committed) return "saved";
      return error instanceof ApiError && error.code !== "INVALID_RESPONSE"
        ? "failed"
        : "unknown";
    } finally {
      setBusy(false);
    }
  };
  const closePanel = () => {
    setDefinition(null);
    setPreview(null);
    setProviderDraft(null);
    setProviderPreview(null);
  };
  const edit = (row: Record<string, unknown>) => {
    const draft = structuredClone(row.draft) as {
      terms: { identity: { revision: number } };
    };
    draft.terms.identity.revision = Number(row.revision) + 1;
    closePanel();
    setDefinition(draft);
    setBaseline(JSON.stringify(draft));
    setExpected(Number(row.revision));
    setSelected(String(row._id));
  };
  const draft = definition as {
    kind?: string;
    terms?: { productType?: string; productSchemaVersion?: number };
    fields?: unknown;
  } | null;
  const catalogSchema = structuredClone(view.catalogSchema) as FormSchema;
  if (draft?.kind === "consumption") {
    const variants = catalogSchema.oneOf ?? catalogSchema.anyOf ?? [];
    const consumption = variants.find(
      (v) => v.properties?.kind?.const === "consumption",
    );
    if (consumption?.properties) {
      delete consumption.properties.fields;
      const terms = consumption.properties.terms;
      if (terms?.properties) {
        delete terms.properties.productType;
        delete terms.properties.productSchemaVersion;
      }
    }
  }
  const productType = view.productTypes.find(
    (t) =>
      t.id === draft?.terms?.productType &&
      t.schemaVersion === draft?.terms?.productSchemaVersion,
  );
  const canSave = draft?.kind !== "consumption" || Boolean(productType);
  function saveDraft(): Promise<SaveResult> {
    if (!canSave || !draftForm.current?.reportValidity())
      return Promise.resolve("failed");
    return run(
      { action: "save", definition, expectedRevision: expected },
      (result) => {
        setSelected(String(result.id));
        setDefinition(null);
        setPreview(null);
      },
    );
  }
  const dirty =
    expected > 0 &&
    definition !== null &&
    JSON.stringify(definition) !== baseline;
  useLeaveGuard({ dirty, save: saveDraft });
  // Closing the panel or switching sections asks before dropping unsaved draft edits.
  const discardThen = (next: () => void) =>
    dirty ? setPendingDiscard(() => next) : next();
  const switchSection = (section: Section) =>
    discardThen(() => {
      closePanel();
      setRefund(null);
      setDetails(null);
      setMessage("");
      setBusy(true);
      void load(section)
        .catch((e) => setMessage(String(e)))
        .finally(() => setBusy(false));
    });
  const panelOpen =
    definition !== null ||
    preview !== null ||
    providerDraft !== null ||
    providerPreview !== null;
  const status = (
    <p role="status" className="text-sm empty:hidden">
      {message}
    </p>
  );
  return (
    <div className="space-y-6" aria-busy={busy}>
      <nav aria-label="Commerce sections" className="flex flex-wrap gap-2">
        {sections.map((section) => (
          <Button
            key={section}
            size="sm"
            variant={view.section === section ? "default" : "outline"}
            aria-pressed={view.section === section}
            disabled={busy}
            onClick={() => switchSection(section)}
          >
            {section[0].toUpperCase() + section.slice(1)}
          </Button>
        ))}
      </nav>
      {!panelOpen && status}
      {["orders", "subscriptions"].includes(view.section) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            void load()
              .catch((e) => setMessage(String(e)))
              .finally(() => setBusy(false));
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <Field>
            <FieldLabel htmlFor="commerce-uid">Account UID</FieldLabel>
            <Input
              id="commerce-uid"
              value={uid}
              onChange={(e) =>
                setUids({ ...uids, [view.section]: e.target.value })
              }
            />
          </Field>
          <SubmitButton pending={busy}>Filter</SubmitButton>
        </form>
      )}
      {view.section === "catalogs" && (
        <Button
          disabled={busy}
          onClick={() => {
            closePanel();
            setDefinition(initialValue(view.catalogSchema as FormSchema));
            setExpected(0);
            setSelected("");
          }}
        >
          Create catalog entry
        </Button>
      )}
      {view.rows.length > 0 && (
        <div className="rounded-xl border bg-card">
          <Table className="min-w-[44rem]">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="w-[30%]">
                  Entry
                </TableHead>
                <TableHead scope="col">Summary</TableHead>
                <TableHead scope="col">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.rows.map((row) => (
                <TableRow key={String(row._id)}>
                  <TableHead
                    scope="row"
                    className="h-auto py-3 align-top font-mono text-xs break-all whitespace-normal text-foreground"
                  >
                    <bdi>{String(row._id)}</bdi>
                  </TableHead>
                  <TableCell className="space-y-1 py-3 align-top text-sm whitespace-normal">
                    <p>
                      {view.section === "catalogs"
                        ? `Draft revision ${row.revision}; published ${row.publishedRevision ?? "never"}`
                        : view.section === "orders"
                          ? `${row.amount} credits charged; ${row.refunded} refunded`
                          : `State: ${row.state}`}
                    </p>
                    {row.uid !== undefined && (
                      <p className="break-all">
                        Account:{" "}
                        <Link
                          className="underline"
                          href={`/admin/users/${encodeURIComponent(String(row.uid))}`}
                        >
                          <bdi>{String(row.uid)}</bdi>
                        </Link>
                      </p>
                    )}
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-1 sm:grid-cols-[auto_1fr_auto_1fr]">
                      {rowDetails(view.section, row).map(([name, value]) => (
                        <div key={name} className="contents">
                          <dt className="text-muted-foreground">{name}</dt>
                          <dd
                            className={
                              idFields.has(name) ? "break-all" : "break-words"
                            }
                          >
                            <bdi>{value}</bdi>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </TableCell>
                  <TableCell className="py-3 align-top whitespace-normal">
                    <div className="flex flex-wrap gap-2">
                      {view.section === "catalogs" && (
                        <>
                          <Button
                            disabled={busy}
                            variant="outline"
                            onClick={() => edit(row)}
                          >
                            Edit draft
                          </Button>
                          <Button
                            disabled={busy}
                            onClick={() => {
                              closePanel();
                              setSelected(String(row._id));
                              void run(
                                { action: "preview", id: row._id },
                                setPreview,
                              );
                            }}
                          >
                            Preview publication
                          </Button>
                          <Button
                            disabled={busy}
                            variant="outline"
                            onClick={() => {
                              closePanel();
                              setSelected(String(row._id));
                              setProviderDraft(
                                initialValue(view.providerSchema as FormSchema),
                              );
                            }}
                          >
                            Provider catalog
                          </Button>
                        </>
                      )}
                      {view.section === "publications" &&
                        row.state !== "verified" && (
                          <Button
                            disabled={busy}
                            onClick={() =>
                              void run({
                                action: "provider-reconcile",
                                id: row._id,
                              })
                            }
                          >
                            Read provider status
                          </Button>
                        )}
                      {view.section === "orders" &&
                        Number(row.amount) > Number(row.refunded) && (
                          <Button
                            disabled={busy}
                            variant="outline"
                            onClick={() =>
                              setRefund({
                                chargeId: String(row._id),
                                uid: String(row.uid),
                                amount:
                                  Number(row.amount) - Number(row.refunded),
                                reason: "",
                                key: crypto.randomUUID(),
                              })
                            }
                          >
                            Refund credits
                          </Button>
                        )}
                      <Button
                        variant="ghost"
                        onClick={() => setDetails(row)}
                        aria-label={`Details of ${String(row._id)}`}
                      >
                        Details
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {view.rows.length === 0 && (
        <p className="text-muted-foreground">No entries yet.</p>
      )}
      {view.next && (
        <Button
          disabled={busy}
          variant="outline"
          onClick={() =>
            void load(view.section, view.next!).catch((e) =>
              setMessage(String(e)),
            )
          }
        >
          Next page
        </Button>
      )}
      <Dialog
        open={details !== null}
        onOpenChange={(open) => !open && setDetails(null)}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Record details</DialogTitle>
            <DialogDescription className="break-all">
              <bdi>{String(details?._id ?? "")}</bdi>
            </DialogDescription>
          </DialogHeader>
          {details && <RecordSummary value={details} />}
        </DialogContent>
      </Dialog>
      <Sheet
        open={panelOpen}
        onOpenChange={(open) => {
          if (!open) discardThen(closePanel);
        }}
      >
        <SheetContent
          side="right"
          className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
        >
          {definition !== null && (
            <form
              ref={draftForm}
              className="flex min-h-0 flex-1 flex-col"
              onInvalidCapture={onInvalid}
              onSubmit={(event) => {
                event.preventDefault();
                void saveDraft();
              }}
            >
              <SheetHeader className="border-b pe-12">
                <SheetTitle>Catalog draft</SheetTitle>
                <SheetDescription>
                  Changes create a new version. Accepted orders and subscribers
                  retain their snapshots.
                </SheetDescription>
              </SheetHeader>
              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {status}
                <SchemaSections
                  key={`${selected}:${expected}`}
                  name="catalog-draft"
                  schema={catalogSchema}
                  value={definition}
                  disabled={busy}
                  onChange={(value) => {
                    setDefinition(value);
                    setPreview(null);
                  }}
                  extra={
                    draft?.kind === "consumption"
                      ? [
                          {
                            key: "product",
                            title: "Product settings",
                            content: (
                              <fieldset disabled={busy} className="space-y-3">
                                <FieldLabel htmlFor="product-type">
                                  Product type
                                </FieldLabel>
                                <select
                                  id="product-type"
                                  className="h-10 w-full rounded-md border bg-background px-3"
                                  value={
                                    productType
                                      ? `${productType.id}:${productType.schemaVersion}`
                                      : ""
                                  }
                                  required
                                  onChange={(e) => {
                                    const type = view.productTypes.find(
                                      (t) =>
                                        `${t.id}:${t.schemaVersion}` ===
                                        e.target.value,
                                    );
                                    if (type)
                                      setDefinition({
                                        ...draft,
                                        terms: {
                                          ...draft.terms,
                                          productType: type.id,
                                          productSchemaVersion:
                                            type.schemaVersion,
                                        },
                                        fields: initialValue(
                                          type.fields as FormSchema,
                                        ),
                                      });
                                  }}
                                >
                                  <option value="">
                                    Select a registered product type
                                  </option>
                                  {view.productTypes.map((t) => (
                                    <option
                                      key={`${t.id}:${t.schemaVersion}`}
                                      value={`${t.id}:${t.schemaVersion}`}
                                    >
                                      {t.id} v{t.schemaVersion}
                                    </option>
                                  ))}
                                </select>
                                {productType && (
                                  <SchemaFields
                                    key={`${productType.id}:${productType.schemaVersion}`}
                                    schema={productType.fields as FormSchema}
                                    value={draft.fields}
                                    label="Product settings"
                                    bare
                                    describe={false}
                                    onChange={(fields) =>
                                      setDefinition({ ...draft, fields })
                                    }
                                    disabled={busy}
                                  />
                                )}
                              </fieldset>
                            ),
                          },
                        ]
                      : []
                  }
                />
                <p className="text-sm">
                  Registered product types:{" "}
                  {view.productTypes
                    .map((v) => `${v.id} v${v.schemaVersion}`)
                    .join(", ") ||
                    "None. Register a trusted project extension before creating consumption products."}
                </p>
              </div>
              <SheetFooter className="flex-row border-t">
                <SubmitButton pending={busy} disabled={!canSave}>
                  Save draft
                </SubmitButton>
              </SheetFooter>
            </form>
          )}
          {preview && (
            <>
              <SheetHeader className="border-b pe-12">
                <SheetTitle>Publish this exact revision?</SheetTitle>
                <SheetDescription className="break-all">
                  Catalog entry <bdi>{String(preview.id)}</bdi>, revision{" "}
                  {String(preview.revision)}
                </SheetDescription>
              </SheetHeader>
              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {status}
                <RecordSummary value={preview.definition} />
              </div>
              <SheetFooter className="flex-row flex-wrap border-t">
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run(
                      {
                        action: "publish",
                        id: preview.id,
                        revision: preview.revision,
                        hash: preview.hash,
                      },
                      () => setPreview(null),
                    )
                  }
                >
                  Publish local catalog
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setPreview(null)}
                >
                  Cancel
                </Button>
              </SheetFooter>
            </>
          )}
          {providerDraft !== null && (
            <>
              <SheetHeader className="border-b pe-12">
                <SheetTitle className="break-all">
                  Provider publication for <bdi>{selected}</bdi>
                </SheetTitle>
                <SheetDescription>
                  Preview does not contact the provider. Publish performs the
                  displayed external change and verifies readback.
                </SheetDescription>
              </SheetHeader>
              <div className="flex-1 space-y-6 overflow-y-auto p-4">
                {status}
                <form
                  className="space-y-4"
                  onInvalidCapture={onInvalid}
                  onSubmit={(e) => {
                    e.preventDefault();
                    setKey(crypto.randomUUID());
                    void run(
                      {
                        action: "provider-preview",
                        id: selected,
                        draft: providerDraft,
                      },
                      setProviderPreview,
                    );
                  }}
                >
                  <SchemaSections
                    name="provider-draft"
                    schema={view.providerSchema as FormSchema}
                    value={providerDraft}
                    disabled={busy}
                    onChange={(value) => {
                      setProviderDraft(value);
                      setProviderPreview(null);
                    }}
                  />
                  <Button disabled={busy}>Preview provider change</Button>
                </form>
                {providerPreview && (
                  <section className="space-y-3 border-t pt-4">
                    <h3 className="font-semibold">
                      Publish this provider change?
                    </h3>
                    <RecordSummary value={providerPreview.preview} />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            {
                              action: "provider-publish",
                              key,
                              preview: providerPreview.preview,
                              hash: providerPreview.hash,
                            },
                            () => setProviderPreview(null),
                          )
                        }
                      >
                        Publish to provider and verify
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setProviderPreview(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </section>
                )}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => !open && setPendingDiscard(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved draft changes?</AlertDialogTitle>
            <AlertDialogDescription>
              Your edits to this catalog draft have not been saved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const next = pendingDiscard;
                setPendingDiscard(null);
                next?.();
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {refund && (
        <form
          className="space-y-3 rounded-lg border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            // The request is sent only from the confirmation dialog below.
            setConfirmRefund(true);
          }}
        >
          <h2 className="font-semibold">
            Refund consumption charge {refund.chargeId}
          </h2>
          <FieldLabel htmlFor="refund-amount">Credits</FieldLabel>
          <Input
            id="refund-amount"
            type="number"
            min={1}
            required
            value={refund.amount}
            onChange={(e) =>
              setRefund({
                ...refund,
                amount: parseSchemaNumber(e.target.value),
              })
            }
          />
          <FieldLabel htmlFor="refund-reason">Audit reason</FieldLabel>
          <Input
            required
            id="refund-reason"
            value={refund.reason}
            onChange={(e) => setRefund({ ...refund, reason: e.target.value })}
          />
          <p className="text-sm">
            This returns account credits. Store payment refunds must be issued
            through the provider and reconciled by the billing worker.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button ref={reviewRefund} disabled={busy}>
              Review refund
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRefund(null)}
            >
              Cancel
            </Button>
          </div>
          <AlertDialog open={confirmRefund} onOpenChange={setConfirmRefund}>
            <AlertDialogContent
              // Opened by form submit, not a trigger, so return focus here.
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                reviewRefund.current?.focus();
              }}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Refund {credits(Number(refund.amount))}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Grants {credits(Number(refund.amount))} back to account{" "}
                  <bdi>{refund.uid}</bdi> for order{" "}
                  <bdi>
                    {String(
                      view.rows.find((r) => String(r._id) === refund.chargeId)
                        ?.orderId ?? "unknown",
                    )}
                  </bdi>{" "}
                  (charge <bdi>{refund.chargeId}</bdi>). No store payment is
                  refunded.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={busy}
                  onClick={() =>
                    void run(
                      {
                        action: "refund",
                        ...refund,
                        amount: Number(refund.amount),
                      },
                      () => setRefund(null),
                    )
                  }
                >
                  Refund {credits(Number(refund.amount))}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </form>
      )}
    </div>
  );
}
