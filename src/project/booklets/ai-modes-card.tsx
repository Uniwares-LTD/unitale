"use client";

// Administration copy is English/LTR by design (no locale catalogs).
import { useState } from "react";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import type { SaveResult } from "@/lib/design-helpers";
import type { AiModesAdminView } from "@/lib/server/booklets/ai-modes";
import type { simulatedSummary } from "@/lib/server/booklets/call-origins";
import { useLeaveGuard } from "@/components/leave-guard";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { StatusBadge } from "@/components/status-badge";
import { toast } from "@/components/toast";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type Modes = NonNullable<AiModesAdminView["modes"]>;
type Mode = Modes["text"];
type Summary = Awaited<ReturnType<typeof simulatedSummary>>;

const modes = z.object({
  text: z.enum(["real", "fake"]),
  image: z.enum(["real", "fake"]),
});
const savedModes: z.ZodType<AiModesAdminView> = z.object({
  modes: modes.nullable(),
  reason: z.enum(["production", "saved", "default", "invalid", "environment"]),
  fakeAllowed: z.boolean(),
  version: z.string(),
  stored: modes.nullable(),
  storedState: z.enum(["missing", "invalid", "valid"]),
  history: z.array(
    z.object({
      id: z.string(),
      at: z.string().nullable(),
      actorUid: z.string(),
      previous: modes.nullable(),
      next: modes.nullable(),
    }),
  ),
});

const label = (mode: Mode) => (mode === "fake" ? "Fake" : "Real");
const pair = (value: Modes | null) =>
  value
    ? `Text ${label(value.text)} · Image ${label(value.image)}`
    : "Not set or invalid";
const usesFake = (value: Modes | null) =>
  value?.text === "fake" || value?.image === "fake";
const time = (at: string | null) => at?.replace("T", " ").slice(0, 16) ?? "—";

const choices: { key: keyof Modes; legend: string; help: string }[] = [
  {
    key: "text",
    legend: "Text AI",
    help: "Covers story writing, page planning and reviews. A review that includes any fake picture is always simulated.",
  },
  {
    key: "image",
    legend: "Image AI",
    help: "Fake saves labelled placeholder pictures at the requested size.",
  },
];

function State({ view }: { view: AiModesAdminView }) {
  if (!view.modes)
    return (
      <Notice tone="error" title="New AI calls are stopped">
        {view.reason === "environment"
          ? "This server’s environment isn’t recognized, so Fake isn’t allowed. Save Real for both to resume."
          : "The saved setting can’t be read. Choose both modes and save to repair it."}
      </Notice>
    );
  return (
    <>
      {usesFake(view.modes) && (
        <Notice tone="warning" title="Fake AI is on">
          {pair(view.modes)}. New steps that use Fake AI make no provider call.
          Books with any fake part can’t be used as quality evidence.
        </Notice>
      )}
      {view.reason === "production" &&
        (usesFake(view.stored) || view.storedState === "invalid") && (
          <Notice tone="warning" title="Saved setting ignored in production">
            {view.storedState === "invalid"
              ? "The saved setting is invalid. "
              : `The saved setting is ${pair(view.stored)}. `}
            Production always uses Real AI. Save Real for both to clear this
            warning.
          </Notice>
        )}
    </>
  );
}

export function AiModesCard({
  initial,
  simulated,
}: {
  initial: AiModesAdminView;
  simulated: Summary;
}) {
  const shown = (view: AiModesAdminView): Modes =>
    view.stored ?? view.modes ?? { text: "real", image: "real" };
  const [view, setView] = useState(initial);
  const [values, setValues] = useState(() => shown(initial));
  const [notice, setNotice] = useState<{
    title: string;
    body: string;
    reload: boolean;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const baseline = shown(view);
  const dirty =
    values.text !== baseline.text || values.image !== baseline.image;
  // A missing or invalid setting can be saved as shown.
  const blocked = usesFake(values) && !view.fakeAllowed;
  const canSave =
    !blocked && !notice?.reload && (dirty || view.storedState !== "valid");

  async function save(): Promise<SaveResult> {
    if (pending) return "unknown";
    if (!canSave) return "failed";
    setPending(true);
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets/ai-modes", savedModes, {
        method: "PUT",
        body: { ...values, expectedVersion: view.version },
      });
      setView(result);
      setValues(shown(result));
      toast.confirm("AI test modes saved. They apply from the next step.");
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
              body: "The save couldn’t be confirmed. Reload this page and check the modes before trying again.",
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
        <CardTitle role="heading" aria-level={2}>
          AI test modes
        </CardTitle>
        <CardDescription>
          Changes apply from the next step, including in books already under
          way. Calls already sent finish as they started. Customer credits and
          package limits are the same in every mode.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <State view={view} />
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">In use now</dt>
            <dd className="mt-1 flex flex-wrap gap-2">
              {view.modes ? (
                choices.map(({ key, legend }) => (
                  <StatusBadge
                    key={key}
                    tone={view.modes![key] === "fake" ? "warning" : "success"}
                  >
                    {legend}: {label(view.modes![key])}
                  </StatusBadge>
                ))
              ) : (
                <StatusBadge tone="error">Stopped</StatusBadge>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Saved setting</dt>
            <dd className="mt-1">
              {view.storedState === "missing"
                ? "None saved"
                : view.storedState === "invalid"
                  ? "Invalid"
                  : pair(view.stored)}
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
          <div className="grid gap-6 sm:grid-cols-2">
            {choices.map(({ key, legend, help }) => (
              <FieldSet key={key} className="gap-3">
                <FieldLegend className="text-sm font-medium">
                  {legend}
                </FieldLegend>
                <RadioGroup
                  aria-label={legend}
                  aria-describedby={`ai-mode-${key}-help`}
                  value={values[key]}
                  disabled={pending}
                  onValueChange={(value) =>
                    setValues((old) => ({ ...old, [key]: value as Mode }))
                  }
                  className="grid grid-cols-2 gap-3"
                >
                  {(["real", "fake"] as const).map((mode) => (
                    <FieldLabel
                      key={mode}
                      htmlFor={`ai-mode-${key}-${mode}`}
                      className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border bg-card p-3 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[[data-state=checked]]:border-primary"
                    >
                      <RadioGroupItem
                        id={`ai-mode-${key}-${mode}`}
                        value={mode}
                        disabled={mode === "fake" && !view.fakeAllowed}
                      />
                      {label(mode)}
                    </FieldLabel>
                  ))}
                </RadioGroup>
                <FieldDescription id={`ai-mode-${key}-help`}>
                  {help}
                </FieldDescription>
              </FieldSet>
            ))}
          </div>
          {!view.fakeAllowed && (
            <p className="text-sm text-muted-foreground">
              Fake AI isn’t allowed in this environment.
            </p>
          )}
          <SubmitButton pending={pending} disabled={!canSave}>
            Save AI test modes
          </SubmitButton>
        </form>

        <section aria-labelledby="ai-modes-usage" className="space-y-2">
          <h3 id="ai-modes-usage" className="text-sm font-medium">
            Simulated calls
          </h3>
          <p className="text-sm text-muted-foreground">
            Text {simulated.text} · Image {simulated.image} · Reviews{" "}
            {simulated.reviews}. These are kept out of provider usage and cost.
          </p>
          {simulated.books.length > 0 && (
            <>
              <p className="text-sm text-muted-foreground">
                These book versions can’t be used as quality evidence. Neither
                can any version started from them or reusing their parts. Up to
                20 are shown, newest first.
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Production</TableHead>
                    <TableHead>Simulated calls</TableHead>
                    <TableHead>Fake-provider Runs</TableHead>
                    <TableHead>Evidence</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {simulated.books.map((row) => (
                    <TableRow key={row.productionId}>
                      <TableCell dir="ltr" className="font-mono text-xs">
                        {row.productionId.slice(0, 16)}
                      </TableCell>
                      <TableCell>{row.calls}</TableCell>
                      <TableCell>{row.fakeRuns}</TableCell>
                      <TableCell>
                        <StatusBadge tone="warning">
                          Test/Fake: excluded
                        </StatusBadge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </section>

        <section aria-labelledby="ai-modes-history" className="space-y-2">
          <h3 id="ai-modes-history" className="text-sm font-medium">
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
                    <TableCell>{time(row.at)}</TableCell>
                    <TableCell dir="ltr" className="font-mono text-xs">
                      {row.actorUid}
                    </TableCell>
                    <TableCell>{pair(row.previous)}</TableCell>
                    <TableCell>{pair(row.next)}</TableCell>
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
