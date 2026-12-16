"use client";

import { formatAdminNumber, personaHelp } from "@/lib/admin-labels";
import { EmptyState, Notice, SubmitButton } from "@/components/page-patterns";

import { useId, useRef, useState } from "react";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import {
  personaFieldsSchema,
  type PersonaFields,
} from "@/lib/contracts/personas";
import type { personasView } from "@/lib/server/runs/personas";
import { CompletionEditor } from "./persona-completion-editor";
import { HelpTip, SettingsField } from "./admin-editors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldLabel } from "@/components/ui/field";
import { useLeaveGuard } from "@/components/leave-guard";
import type { SaveResult } from "@/lib/design-helpers";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
type View = Awaited<ReturnType<typeof personasView>>;
type Row = View["personas"][number];
function PersonaForm({
  initial,
  saved,
  onBusyChange,
}: {
  initial: Row;
  saved: (row: Row) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const prefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [fields, setFields] = useState<PersonaFields>(() => ({
    name: initial.name,
    description: initial.description,
    instructions: initial.instructions,
    enabled: initial.enabled,
    archived: initial.archived,
    pricing: initial.pricing,
    maxCalls: initial.maxCalls,
  }));
  const [baseline] = useState(() => JSON.stringify(fields));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function save(): Promise<SaveResult> {
    if (busy || !formRef.current?.checkValidity()) return "failed";
    setBusy(true);
    onBusyChange(true);
    setMessage("");
    try {
      saved(
        await api(
          "/api/admin/personas",
          personaFieldsSchema.extend({
            id: z.string(),
            revision: z.number().int(),
            updatedAt: z.string(),
          }),
          {
            method: "POST",
            body: {
              id: initial.id,
              revision: initial.revision,
              fields,
              reason,
            },
          },
        ),
      );
      setMessage("Saved.");
      return "saved";
    } catch (e) {
      setMessage(
        e instanceof ApiError
          ? e.message
          : "Could not confirm the save. Reload before retrying.",
      );
      return e instanceof ApiError && e.code !== "INVALID_RESPONSE"
        ? "failed"
        : "unknown";
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  }
  useLeaveGuard({
    dirty:
      initial.revision > 0 &&
      (JSON.stringify(fields) !== baseline || Boolean(reason)),
    save,
  });
  return (
    <form
      ref={formRef}
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void save();
      }}
    >
      {(["name", "description", "instructions"] as const).map((name) => (
        <Field className="space-y-2" key={name}>
          <div className="flex items-center gap-1">
            <FieldLabel htmlFor={`${prefix}-${name}`}>
              {name === "instructions"
                ? "Persona instructions"
                : name === "name"
                  ? "Name"
                  : "Description"}
            </FieldLabel>
            <HelpTip
              label={
                name === "instructions"
                  ? "Persona instructions"
                  : name === "name"
                    ? "Name"
                    : "Description"
              }
            >
              {personaHelp[name]}
            </HelpTip>
          </div>
          {name === "name" ? (
            <Input
              id={`${prefix}-${name}`}
              maxLength={100}
              required
              value={fields[name]}
              onChange={(e) => setFields({ ...fields, [name]: e.target.value })}
            />
          ) : (
            <Textarea
              id={`${prefix}-${name}`}
              maxLength={name === "instructions" ? 3000 : 500}
              required={name === "instructions"}
              value={fields[name]}
              onChange={(e) => setFields({ ...fields, [name]: e.target.value })}
            />
          )}
        </Field>
      ))}
      {(["enabled", "archived"] as const).map((name) => (
        <div className="flex items-center gap-2" key={name}>
          <Checkbox
            id={`${prefix}-${name}`}
            checked={fields[name]}
            onCheckedChange={(v) =>
              setFields({ ...fields, [name]: v === true })
            }
          />
          <FieldLabel htmlFor={`${prefix}-${name}`}>
            {name === "enabled" ? "Enabled" : "Archived"}
          </FieldLabel>
          <HelpTip label={name === "enabled" ? "Enabled" : "Archived"}>
            {personaHelp[name]}
          </HelpTip>
        </div>
      ))}
      <SettingsField
        name="pricing"
        tokenPricingOnly
        value={fields.pricing}
        onChange={(pricing) =>
          setFields({
            ...fields,
            pricing: pricing as PersonaFields["pricing"],
          })
        }
      />
      <div className="flex items-center gap-1">
        <FieldLabel htmlFor={`${prefix}-limit`}>
          Maximum answers per attempt (1–100)
        </FieldLabel>
        <HelpTip label="Maximum answers per attempt">
          {personaHelp.maxCalls}
        </HelpTip>
      </div>
      <Input
        id={`${prefix}-limit`}
        type="number"
        min={1}
        max={100}
        value={fields.maxCalls}
        onChange={(e) =>
          setFields({ ...fields, maxCalls: Number(e.target.value) })
        }
      />
      <div className="flex items-center gap-1">
        <FieldLabel htmlFor={`${prefix}-reason`}>
          Change reason (optional)
        </FieldLabel>
        <HelpTip label="Change reason">{personaHelp.reason}</HelpTip>
      </div>
      <Input
        id={`${prefix}-reason`}
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
      />
      <SubmitButton pending={busy}>
        {busy ? "Saving…" : "Save persona"}
      </SubmitButton>
      {message && <Notice title={message} />}
    </form>
  );
}
function newPersona(instructions: string): Row {
  return {
    id: crypto.randomUUID(),
    revision: 0,
    updatedAt: new Date().toISOString(),
    name: "",
    description: "",
    instructions,
    enabled: false,
    archived: false,
    pricing: { mode: "fixed", credits: 1 },
    maxCalls: 10,
  };
}
function PersonaDialog({
  row,
  saved,
}: {
  row?: Row;
  saved: (row: Row) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Row>();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) setDraft(row ?? newPersona("Answer as this persona."));
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button variant={row ? "outline" : "default"}>
          {row ? "Edit persona" : "Add persona"}
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle>{row ? `Edit ${row.name}` : "Add persona"}</DialogTitle>
          <DialogDescription>
            Set the role instructions, pricing and answer limit for this
            persona.
          </DialogDescription>
        </DialogHeader>
        {open && draft && (
          <PersonaForm
            key={draft.id}
            initial={draft}
            onBusyChange={setBusy}
            saved={(next) => {
              saved(next);
              setOpen(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
export function PersonaEditor({ initial }: { initial: View }) {
  const [rows, setRows] = useState(initial.personas);
  const [completionReady, setCompletionReady] = useState(
    initial.completion.ready,
  );
  const [tab, setTab] = useState<"personas" | "model">("personas");
  function saved(next: Row) {
    setRows((old) =>
      old.some((row) => row.id === next.id)
        ? old.map((row) => (row.id === next.id ? next : row))
        : [...old, next],
    );
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["personas", `Personas (${rows.length})`],
              ["model", "Model settings"],
            ] as const
          ).map(([id, label]) => (
            <Button
              key={id}
              type="button"
              size="sm"
              variant={tab === id ? "default" : "outline"}
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              {label}
            </Button>
          ))}
        </div>
        {tab === "personas" && <PersonaDialog saved={saved} />}
      </div>
      <div hidden={tab !== "model"}>
        <CompletionEditor
          initial={initial.completion}
          onReady={setCompletionReady}
        />
      </div>
      {tab === "personas" && rows.length > 0 && (
        <div className="rounded-xl border bg-card">
          <Table className="min-w-[56rem]">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="w-[24%]">
                  Persona
                </TableHead>
                <TableHead scope="col">Status</TableHead>
                <TableHead scope="col" className="w-[38%]">
                  Instructions
                </TableHead>
                <TableHead scope="col">Limits</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableHead
                    scope="row"
                    className="h-auto py-3 align-top whitespace-normal"
                  >
                    <span className="block break-words font-semibold text-foreground">
                      {row.name}
                    </span>
                    {row.description && (
                      <span className="mt-1 block break-words text-sm font-normal text-muted-foreground">
                        {row.description}
                      </span>
                    )}
                  </TableHead>
                  <TableCell className="py-3 align-top whitespace-normal">
                    <div className="flex flex-wrap gap-2">
                      <Badge
                        variant={
                          row.enabled && !row.archived ? "default" : "secondary"
                        }
                      >
                        {row.archived
                          ? "Archived"
                          : row.enabled
                            ? "Enabled"
                            : "Disabled"}
                      </Badge>
                      {!completionReady && (
                        <Badge variant="outline">Completion unavailable</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="py-3 align-top whitespace-normal">
                    <p
                      className="line-clamp-2 text-sm text-muted-foreground"
                      title={row.instructions}
                    >
                      {row.instructions}
                    </p>
                  </TableCell>
                  <TableCell className="min-w-40 py-3 align-top text-sm whitespace-normal text-muted-foreground">
                    {"Up to " +
                      (row.maxCalls === 1
                        ? formatAdminNumber(row.maxCalls) + " answer"
                        : formatAdminNumber(row.maxCalls) + " answers") +
                      " per attempt · Revision " +
                      row.revision}
                  </TableCell>
                  <TableCell className="py-3 align-top">
                    <PersonaDialog row={row} saved={saved} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {tab === "personas" && !rows.length && (
        <EmptyState
          title="No personas yet. Add one to get started."
          description="Personas answer workflow questions during runs."
        />
      )}
    </div>
  );
}
