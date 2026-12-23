"use client";

// Administration copy is English/LTR by design (no locale catalogs).
import { useState } from "react";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import type { SaveResult } from "@/lib/design-helpers";
import type { ManagerModelAdminView } from "@/lib/server/booklets/manager-model";
import { useLeaveGuard } from "@/components/leave-guard";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { toast } from "@/components/toast";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { HelpTip } from "@/components/runs/admin-editors";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { radioCard, recordedTime } from "./admin-choice";

type Model = ManagerModelAdminView["value"];
const model = z.enum(["fast", "strong"]);
const savedView: z.ZodType<ManagerModelAdminView> = z.object({
  value: model,
  stored: model.nullable(),
  storedState: z.enum(["missing", "invalid", "valid"]),
  shipped: model,
  version: z.string(),
  history: z.array(
    z.object({
      id: z.string(),
      at: z.string().nullable(),
      actorUid: z.string(),
      previous: model.nullable(),
      next: model.nullable(),
    }),
  ),
});

const label = (value: Model | null) =>
  value === "fast" ? "Fast" : value === "strong" ? "Strong" : "None";
const help: Record<Model, string> = {
  fast: "Disabled until a faster model passes the decision replay. None has passed yet.",
  strong: "The model every decision used before this setting existed.",
};

export function ManagerModelCard({
  initial,
}: {
  initial: ManagerModelAdminView;
}) {
  const [view, setView] = useState(initial);
  const [value, setValue] = useState<Model>(initial.value);
  const [notice, setNotice] = useState<{
    title: string;
    body: string;
    reload: boolean;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const dirty = value !== view.value;
  // A missing or invalid setting can be saved as shown.
  const canSave = !notice?.reload && (dirty || view.storedState !== "valid");

  async function save(): Promise<SaveResult> {
    if (pending) return "unknown";
    if (!canSave) return "failed";
    setPending(true);
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets/manager-model", savedView, {
        method: "PUT",
        body: { value, expectedVersion: view.version },
      });
      setView(result);
      setValue(result.value);
      toast.confirm("Manager model saved. It applies from the next decision.");
      return "saved";
    } catch (cause) {
      const known =
        cause instanceof ApiError &&
        [
          "CONFLICT",
          "FORBIDDEN",
          "UNAUTHENTICATED",
          "ACCOUNT_CHANGED",
          "INVALID_INPUT",
        ].includes(cause.code);
      setNotice(
        known
          ? {
              title: "Not saved",
              body: (cause as ApiError).message,
              reload: (cause as ApiError).code === "CONFLICT",
            }
          : {
              title: "Outcome unknown",
              body: "The save couldn’t be confirmed. Reload this page and check the model before trying again.",
              reload: true,
            },
      );
      return known ? "failed" : "unknown";
    } finally {
      setPending(false);
    }
  }

  useLeaveGuard({ dirty, save });

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle
          role="heading"
          aria-level={2}
          className="flex items-center gap-1"
        >
          Manager model
          <HelpTip label="Manager model">
            Changes apply from the next decision, including in books already
            under way.
          </HelpTip>
        </CardTitle>
        <CardDescription>
          The model the booklet Manager uses for its decisions.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">In use now</dt>
            <dd className="mt-1">{label(view.value)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Saved setting</dt>
            <dd className="mt-1">
              {view.storedState === "missing"
                ? `None saved (default ${label(view.shipped)})`
                : view.storedState === "invalid"
                  ? `Invalid (default ${label(view.shipped)} in use)`
                  : label(view.stored)}
            </dd>
          </div>
        </dl>
        {notice && (
          <Notice
            tone={notice.reload ? "warning" : "error"}
            title={notice.title}
          >
            {notice.body}
          </Notice>
        )}
        <form
          noValidate
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save();
          }}
        >
          <FieldSet className="gap-3">
            <FieldLegend className="flex items-center gap-1 text-sm font-medium">
              Decision model
              <HelpTip label="Decision model">
                Fast: {help.fast} Strong: {help.strong}
              </HelpTip>
            </FieldLegend>
            <RadioGroup
              aria-label="Decision model"
              value={value}
              disabled={pending}
              onValueChange={(next) => setValue(next as Model)}
              className="grid gap-3 sm:grid-cols-2"
            >
              {(["fast", "strong"] as const).map((option) => (
                <FieldLabel
                  key={option}
                  htmlFor={`manager-model-${option}`}
                  className={radioCard}
                >
                  <RadioGroupItem
                    id={`manager-model-${option}`}
                    value={option}
                    // A saved Fast still shows, and can be changed to Strong.
                    disabled={option === "fast"}
                  />
                  {label(option)}
                </FieldLabel>
              ))}
            </RadioGroup>
          </FieldSet>
          <SubmitButton pending={pending} disabled={!canSave}>
            Save Manager model
          </SubmitButton>
        </form>

        <section aria-labelledby="manager-model-history" className="space-y-2">
          <h3 id="manager-model-history" className="text-sm font-medium">
            Recent changes
          </h3>
          {view.history.length === 0 ? (
            <p className="text-sm text-muted-foreground">None recorded.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time (UTC)</TableHead>
                  <TableHead>Administrator</TableHead>
                  <TableHead>From</TableHead>
                  <TableHead>To</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {view.history.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{recordedTime(row.at)}</TableCell>
                    <TableCell dir="ltr" className="font-mono text-xs">
                      {row.actorUid}
                    </TableCell>
                    <TableCell>{label(row.previous)}</TableCell>
                    <TableCell>{label(row.next)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </section>
      </CardContent>
    </Card>
  );
}
