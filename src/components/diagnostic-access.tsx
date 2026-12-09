"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { Copy, Check } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import {
  grantListSchema,
  grantCreatedSchema,
  type GrantCreated,
  type GrantView,
} from "@/lib/contracts/diagnostics";
import { DateLabel } from "./localized-value";
import { Notice, SubmitButton } from "./page-patterns";
import { TransientNotice } from "./transient-notice";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { FieldLabel } from "./ui/field";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog";

type Message = { tone: "success" | "error" | "warning"; text: string };

/**
 * One permanent, full-access diagnostic grant per administrator (#91). It is
 * valid until revoked; creating another replaces your previous grant.
 */
export function DiagnosticAccess({
  availability,
}: {
  availability: { enabled: boolean };
}) {
  const id = useId();
  const copyInput = useRef<HTMLTextAreaElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [grants, setGrants] = useState<GrantView[] | null>(null);
  const [created, setCreated] = useState<GrantCreated | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const mine = grants?.find((grant) => grant.mine) ?? null;

  const describe = useCallback((error: unknown): Message => {
    if (!(error instanceof ApiError))
      return {
        tone: "warning",
        text: "The request outcome is uncertain. Reload the page before trying again.",
      };
    switch (error.code) {
      case "DIAGNOSTICS_STORAGE_UNAVAILABLE":
        return {
          tone: "error",
          text: "Diagnostic grant storage (MongoDB) is unavailable.",
        };
      case "NOT_FOUND":
        return {
          tone: "error",
          text: "Diagnostics is disabled in this environment.",
        };
      case "DIAGNOSTIC_GRANT_NOT_FOUND":
        return { tone: "error", text: "That grant is no longer active." };
      default:
        return { tone: "error", text: error.message };
    }
  }, []);
  const load = useCallback(
    (signal?: AbortSignal) =>
      api("/api/admin/diagnostics/grants", grantListSchema, { signal })
        .then((data) => setGrants(data.grants))
        .catch((error: unknown) => {
          if (!signal?.aborted) setMessage(describe(error));
        }),
    [describe],
  );
  useEffect(() => {
    if (!availability.enabled) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [availability.enabled, load]);
  async function create() {
    setBusy(true);
    setMessage(null);
    setCreated(null);
    try {
      const grant = await api(
        "/api/admin/diagnostics/grants",
        grantCreatedSchema,
        { method: "POST", body: {} },
      );
      setCopyStatus("idle");
      setCreated(grant);
      setMessage({ tone: "success", text: "Diagnostic grant created." });
    } catch (error) {
      setMessage(describe(error));
    } finally {
      setBusy(false);
      void load();
    }
  }
  async function revoke(grantId: string) {
    setBusy(true);
    setMessage(null);
    try {
      await api(
        "/api/admin/diagnostics/grants",
        z.object({ ok: z.literal(true), recorded: z.boolean() }),
        { method: "DELETE", body: { id: grantId } },
      );
      if (created?.id === grantId) setCreated(null);
      setMessage({ tone: "success", text: "Diagnostic grant revoked." });
    } catch (error) {
      setMessage(describe(error));
    } finally {
      setBusy(false);
      void load();
    }
  }
  const accessDetails = created
    ? `Diagnostic endpoint: ${created.endpoint} | Authorization: Bearer ${created.credential}`
    : "";
  async function copy() {
    try {
      await navigator.clipboard.writeText(accessDetails);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
      copyInput.current?.focus();
      copyInput.current?.select();
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Diagnostic access</CardTitle>
        <CardDescription>
          A diagnostic grant gives read-only access to every diagnostics
          capability, including stored content. It does not expire and stays
          valid until it is revoked, whatever happens to your session or
          account. Each administrator has at most one grant.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!availability.enabled ? (
          <Notice
            tone="info"
            title="Diagnostics is disabled in this environment."
          />
        ) : (
          <>
            {mine ? (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button ref={createButton} variant="outline" disabled={busy}>
                    Replace my grant
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Replace your grant?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Your current grant stops working immediately and a new one
                      is shown once.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void create()}>
                      Replace
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy) void create();
                }}
              >
                <SubmitButton
                  ref={createButton}
                  pending={busy}
                  disabled={grants === null}
                >
                  Create grant
                </SubmitButton>
              </form>
            )}
            <section className="space-y-3">
              <h3 className="text-sm font-medium">Active grants</h3>
              {grants === null ? (
                <p className="text-sm text-muted-foreground">
                  {message?.tone === "error"
                    ? "Grants could not be loaded. Reload the page to try again."
                    : "Loading grants…"}
                </p>
              ) : grants.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No active grants.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Issued by</TableHead>
                      <TableHead>Grant ID</TableHead>
                      <TableHead>Created</TableHead>
                      <TableHead>Last used</TableHead>
                      <TableHead>
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {grants.map((grant) => (
                      <TableRow key={grant.id}>
                        <TableCell className="break-all" dir="ltr">
                          {grant.issuerEmail ?? grant.issuerUid}
                          {grant.mine ? " (you)" : ""}
                        </TableCell>
                        <TableCell className="font-mono text-xs" dir="ltr">
                          {grant.id}
                        </TableCell>
                        <TableCell>
                          <DateLabel value={grant.createdAt} />
                        </TableCell>
                        <TableCell>
                          {grant.lastUsedAt ? (
                            <DateLabel value={grant.lastUsedAt} />
                          ) : (
                            "Never"
                          )}
                        </TableCell>
                        <TableCell>
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                              >
                                Revoke
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>
                                  Revoke this diagnostic grant?
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                  Requests using this grant stop working
                                  immediately. This cannot be undone.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => void revoke(grant.id)}
                                >
                                  Revoke
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </section>
          </>
        )}
        {message && (
          <TransientNotice
            resetKey={message}
            tone={message.tone}
            title={message.text}
          />
        )}
        {created && (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setCreated(null);
                setCopyStatus("idle");
              }
            }}
          >
            <DialogContent
              className="sm:max-w-lg"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                createButton.current?.focus();
              }}
            >
              <DialogHeader>
                <DialogTitle>Copy diagnostic access</DialogTitle>
                <DialogDescription>
                  Save this string in your diagnostic access file or paste it
                  into the chat. It is shown only once. If you lose it, replace
                  your grant.
                </DialogDescription>
              </DialogHeader>
              <FieldLabel htmlFor={`${id}-access`}>
                Diagnostic access details
              </FieldLabel>
              <div className="flex items-start gap-2">
                <Textarea
                  ref={copyInput}
                  id={`${id}-access`}
                  readOnly
                  value={accessDetails}
                  dir="ltr"
                  rows={5}
                  autoComplete="off"
                  spellCheck={false}
                  className="min-w-0 flex-1 break-all font-mono text-xs"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => void copy()}
                  aria-label="Copy access details"
                >
                  {copyStatus === "copied" ? (
                    <Check aria-hidden="true" />
                  ) : (
                    <Copy aria-hidden="true" />
                  )}
                </Button>
              </div>
              <p role="status" className="text-sm text-muted-foreground">
                {copyStatus === "copied"
                  ? "Copied"
                  : copyStatus === "failed"
                    ? "Copy failed. Select the text and copy it manually."
                    : null}
              </p>
            </DialogContent>
          </Dialog>
        )}
      </CardContent>
    </Card>
  );
}
