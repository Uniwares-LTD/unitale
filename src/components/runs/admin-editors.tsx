"use client";
import { DateLabel } from "@/components/localized-value";

import { AdminStateLabel as StateLabel } from "@/components/admin-state-label";

import { designStyleSchema } from "@/lib/design-styles";
import { project } from "@/lib/project";
import {
  adminFieldHelp,
  adminFieldLabel,
  adminFieldRange,
  adminFieldUnit,
  formatAdminNumber,
} from "@/lib/admin-labels";
import { Info } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { SettingsListEditor, settingsLists } from "./settings-list-editor";
import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import type { settingsView } from "@/lib/server/settings";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldLabel } from "@/components/ui/field";
import { useLeaveGuard } from "@/components/leave-guard";
import type { SaveResult } from "@/lib/design-helpers";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { SubmitButton } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import { TransientNotice } from "@/components/transient-notice";

type Json = z.infer<ReturnType<typeof z.json>>;
function errorMessage(e: unknown) {
  return e instanceof ApiError
    ? e.message
    : e instanceof Error
      ? e.message
      : "Could not confirm the request.";
}
const modes: Record<string, string[]> = {
  defaultStyle: designStyleSchema.options,
  failureCharging: ["success-only", "verified-usage"],
  mode: ["fixed", "tokens", "provider-cost", "hybrid"],
  basis: ["total", "split"],
};
const preset: Record<string, Json> = {
  fixed: { mode: "fixed", credits: 1 },
  tokens: {
    mode: "tokens",
    maxCredits: 10,
    rate: { basis: "total", creditsPerMillion: "1000" },
  },
  "provider-cost": {
    mode: "provider-cost",
    maxCredits: 10,
    currency: "USD",
    creditsPerCurrencyUnit: "100",
  },
  hybrid: {
    mode: "hybrid",
    maxCredits: 10,
    baseCredits: 1,
    usage: {
      mode: "tokens",
      rate: { basis: "total", creditsPerMillion: "1000" },
    },
  },
};
/** Information button with a one-sentence explanation (hover, focus or tap). */
export function HelpTip({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  // Controlled so a tap opens it too; Radix alone ignores touch.
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`About ${label}`}
            onClick={() => setOpen(true)}
            onFocus={(event) => {
              // Open on focus the user chose, not on a dialog's initial focus.
              // preventDefault skips Radix's own open-on-focus handler.
              const dialog = event.currentTarget.closest('[role="dialog"]');
              if (
                !event.currentTarget.matches(":focus-visible") ||
                (dialog && !dialog.contains(event.relatedTarget as Node | null))
              )
                event.preventDefault();
            }}
            className="rounded-full p-1 text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <Info className="size-4" aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent>{children}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
/** Field name with its help behind an information button. */
export function LabelWithHelp({
  name,
  htmlFor,
}: {
  name: string;
  htmlFor?: string;
}) {
  const label = adminFieldLabel(name);
  const help = adminFieldHelp(name);
  return (
    <div className="flex items-center gap-1">
      <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
      {help && <HelpTip label={label}>{help}</HelpTip>}
    </div>
  );
}
/** A number typed in its own unit (factor 1 for plain numbers, KB or MB for sizes) and stored in whole stored units. */
function ScaledNumberInput({
  id,
  value,
  factor,
  range,
  suffix,
  onChange,
}: {
  id: string;
  value: number;
  factor: number;
  range?: { min: number; max: number };
  suffix?: string;
  onChange: (value: number) => void;
}) {
  // Local text keeps a half-typed decimal such as "1." or an emptied box (which "required" refuses).
  const [text, setText] = useState(String(value / factor));
  // A value changed from outside, such as a pricing preset, wins over stale text.
  // A bound below 1 of the shown unit is given in the next smaller one.
  const bound = (n: number) =>
    factor > 1 && n < factor
      ? n >= 1024
        ? `${formatAdminNumber(n / 1024)} KB`
        : `${formatAdminNumber(n)} bytes`
      : `${formatAdminNumber(n / factor)}${suffix ? ` ${suffix}` : ""}`;
  const shown =
    Math.round(Number(text) * factor) === value ? text : String(value / factor);
  return (
    <Input
      id={id}
      type="number"
      min={range ? range.min / factor : 0}
      max={range ? range.max / factor : undefined}
      step={factor > 1 ? "any" : 1}
      required
      // The global validation message is generic; a custom one is left alone.
      onInvalid={(e) => {
        const v = e.currentTarget.validity;
        if (range && (v.rangeUnderflow || v.rangeOverflow))
          e.currentTarget.setCustomValidity(
            `Enter a value from ${bound(range.min)} to ${bound(range.max)}.`,
          );
        else if (v.stepMismatch && factor === 1)
          e.currentTarget.setCustomValidity("Enter a whole number.");
      }}
      onInput={(e) => e.currentTarget.setCustomValidity("")}
      value={shown}
      onChange={(e) => {
        setText(e.target.value);
        onChange(Math.round(Number(e.target.value) * factor));
      }}
    />
  );
}
export function SettingsField({
  name,
  value,
  onChange,
  tokenPricingOnly = false,
}: {
  name: string;
  value: Json;
  tokenPricingOnly?: boolean;
  onChange: (value: Json) => void;
}) {
  const id = useId();
  const [invalid, setInvalid] = useState(false);
  const label = adminFieldLabel(name);
  const unit = adminFieldUnit(name);
  const range = adminFieldRange(name);
  const projectControlsStyle = name === "defaultStyle" && project.theme;
  if (Array.isArray(value) && settingsLists[name])
    return (
      <Field className="col-span-full gap-2" aria-label={label}>
        <LabelWithHelp name={name} />
        <SettingsListEditor
          name={name}
          rows={value as Record<string, string | number>[]}
          onChange={(rows) => onChange(rows as Json)}
        />
      </Field>
    );
  if (Array.isArray(value))
    return (
      <Field className="col-span-full space-y-2">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Textarea
          id={id}
          className="font-mono text-xs"
          defaultValue={JSON.stringify(value, null, 2)}
          aria-invalid={invalid || undefined}
          aria-describedby={`${id}-help`}
          onChange={(e) => {
            // Validate as the administrator types so a bad list is visible before saving.
            try {
              const parsed: unknown = JSON.parse(e.target.value);
              if (!Array.isArray(parsed)) throw new Error("not a list");
              onChange(parsed as Json);
              e.target.setCustomValidity("");
              setInvalid(false);
            } catch {
              e.target.setCustomValidity("Enter a valid JSON list.");
              setInvalid(true);
            }
          }}
        />
        <p
          id={`${id}-help`}
          className={
            invalid
              ? "text-sm text-destructive"
              : "text-sm text-muted-foreground"
          }
        >
          {invalid ? "Enter a valid JSON list." : "A JSON list."}
        </p>
      </Field>
    );
  if (value !== null && typeof value === "object")
    return (
      <fieldset className="col-span-full grid items-end gap-x-4 gap-y-3 rounded-lg border p-4 sm:grid-cols-2 xl:grid-cols-3">
        <legend className="px-2 font-semibold">{label}</legend>
        {Object.entries(value)
          .filter(
            ([key]) =>
              !(tokenPricingOnly && name === "usage" && key === "mode"),
          )
          .map(([key, entry]) => (
            <SettingsField
              key={`${key}-${key === "mode" ? String(entry) : ""}`}
              name={key}
              tokenPricingOnly={tokenPricingOnly}
              value={entry}
              onChange={(next) => {
                if (
                  key === "mode" &&
                  typeof next === "string" &&
                  name !== "usage"
                )
                  onChange(preset[next]);
                else if (key === "mode" && name === "usage")
                  onChange(
                    next === "tokens"
                      ? {
                          mode: "tokens",
                          rate: { basis: "total", creditsPerMillion: "1000" },
                        }
                      : {
                          mode: "provider-cost",
                          currency: "USD",
                          creditsPerCurrencyUnit: "100",
                        },
                  );
                else if (key === "basis")
                  onChange(
                    next === "total"
                      ? { basis: "total", creditsPerMillion: "1000" }
                      : {
                          basis: "split",
                          inputCreditsPerMillion: "1000",
                          outputCreditsPerMillion: "1000",
                        },
                  );
                else onChange({ ...value, [key]: next });
              }}
            />
          ))}
      </fieldset>
    );
  return (
    <div className="space-y-2">
      {typeof value === "boolean" ? (
        <div className="flex items-center gap-2">
          <Checkbox
            id={id}
            checked={value}
            onCheckedChange={(v) => onChange(v === true)}
          />
          <LabelWithHelp name={name} htmlFor={id} />
        </div>
      ) : (
        <>
          <LabelWithHelp name={name} htmlFor={id} />
          {modes[name] ? (
            <Select
              value={String(value)}
              onValueChange={onChange}
              disabled={projectControlsStyle}
            >
              <SelectTrigger
                id={id}
                aria-describedby={
                  projectControlsStyle ? `${id}-theme` : undefined
                }
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {modes[name]
                  .filter(
                    (mode) => !tokenPricingOnly || mode !== "provider-cost",
                  )
                  .map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      <StateLabel value={mode} />
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          ) : (
            <div className="flex items-center gap-2">
              {typeof value === "number" ? (
                <ScaledNumberInput
                  id={id}
                  value={value}
                  factor={unit?.factor ?? 1}
                  range={range}
                  suffix={unit?.suffix}
                  onChange={onChange}
                />
              ) : (
                <Input
                  id={id}
                  type="text"
                  value={String(value ?? "")}
                  onChange={(e) => onChange(e.target.value)}
                />
              )}
              {unit && (
                <span className="shrink-0 text-sm text-muted-foreground">
                  {unit.suffix}
                </span>
              )}
            </div>
          )}
          {projectControlsStyle && (
            <p id={`${id}-theme`} className="text-sm text-muted-foreground">
              This project uses its own theme. Preset selection is disabled.
            </p>
          )}
        </>
      )}
    </div>
  );
}
export function BaseSettingsEditor({
  initial,
  diagnostics,
}: {
  initial: Awaited<ReturnType<typeof settingsView>>;
  diagnostics?: React.ReactNode;
}) {
  const [settings, setSettings] = useState(initial.settings);
  const [baseline, setBaseline] = useState(initial.settings);
  const groups = Object.keys(initial.settings);
  const [group, setGroup] = useState(groups[0] ?? "status");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  async function save(): Promise<SaveResult> {
    if (busy) return "failed";
    const invalid = formRef.current?.querySelector(":invalid");
    if (invalid) {
      setMessage(null);
      // Show the tab that holds the bad field instead of failing silently.
      const owner = invalid.closest("[data-group]")?.getAttribute("data-group");
      if (owner) setGroup(owner);
      requestAnimationFrame(() => formRef.current?.reportValidity());
      return "failed";
    }
    setBusy(true);
    setMessage(null);
    try {
      await api("/api/admin/settings", z.unknown(), {
        method: "POST",
        body: { revision: initial.revision, reason, settings },
      });
      setMessage({ tone: "success", text: "Settings saved." });
      setBaseline(settings);
      setReason("");
      router.refresh();
      return "saved";
    } catch (e) {
      setMessage({ tone: "error", text: errorMessage(e) });
      return e instanceof ApiError && e.code !== "INVALID_RESPONSE"
        ? "failed"
        : "unknown";
    } finally {
      setBusy(false);
    }
  }
  useLeaveGuard({
    dirty:
      JSON.stringify(settings) !== JSON.stringify(baseline) || Boolean(reason),
    save,
  });

  return (
    <div className="space-y-5">
      <form
        ref={formRef}
        className="space-y-5"
        // save() checks validity itself, so a bad field on a hidden tab is shown.
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-wrap gap-2">
          {[...groups, "status", ...(diagnostics ? ["diagnostics"] : [])].map(
            (key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={key === group ? "default" : "outline"}
                aria-pressed={key === group}
                onClick={() => setGroup(key)}
              >
                {key === "status"
                  ? "Status and history"
                  : key === "diagnostics"
                    ? "Diagnostic access"
                    : adminFieldLabel(key)}
              </Button>
            ),
          )}
        </div>
        {groups.map((key) => (
          // Every group stays mounted so a half-typed list survives a tab switch.
          <div key={key} data-group={key} hidden={key !== group}>
            <SettingsField
              name={key}
              value={(settings as Record<string, Json>)[key]}
              onChange={(value) =>
                setSettings(
                  (current) =>
                    ({ ...current, [key]: value }) as typeof settings,
                )
              }
            />
          </div>
        ))}
        {group !== "diagnostics" && group !== "status" && (
          <>
            <FieldLabel htmlFor="settings-reason">
              Change reason (optional)
            </FieldLabel>
            <Input
              id="settings-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <SubmitButton pending={busy}>Save settings</SubmitButton>
          </>
        )}
      </form>
      {message && (
        <TransientNotice
          resetKey={message}
          tone={message.tone}
          title={message.text}
        />
      )}
      {group === "diagnostics" && diagnostics}
      {group === "status" && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Configuration status</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
                {(
                  [
                    ["Dify", initial.configuration.difyMode],
                    [
                      "Management",
                      initial.configuration.managementConfigured
                        ? "configured"
                        : "disabled",
                    ],
                    ["Storage", initial.configuration.storage],
                    ["Payments", initial.configuration.payments],
                  ] as const
                ).map(([term, value]) => (
                  <div key={term} className="contents">
                    <dt className="text-muted-foreground">{term}</dt>
                    <dd>
                      <StateLabel value={value} />
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-sm text-muted-foreground">
                Credentials are set on the server.
              </p>
            </CardContent>
          </Card>
          <section>
            <h2 className="font-semibold">Revision history</h2>
            <p>Current revision: {initial.revision}</p>
            {initial.history.map((row) => (
              <p key={row.revision}>
                Revision {row.revision} · <DateLabel value={row.updatedAt} />
              </p>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
