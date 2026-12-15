"use client";
import { AdminStateLabel as StateLabel } from "@/components/admin-state-label";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useRef, useState, useTransition } from "react";
import { events } from "@/lib/diagnostics";
import {
  auditEvents,
  reportParameters,
  type ReportFilters,
} from "@/lib/contracts/reports";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Field, FieldLabel } from "./ui/field";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "./ui/select";

/** Report address for the form's values, dropping empty and "any" values; paging restarts. */
function reportHref(form: HTMLFormElement, change?: [string, string]) {
  const params = new URLSearchParams(
    [...new FormData(form)].map(([k, v]) => [k, String(v)]),
  );
  if (change) params.set(...change);
  params.delete("page");
  params.delete("cursor");
  return `/admin/reports?${new URLSearchParams(reportParameters(params))}`;
}
// The page remounts this form (keyed by the applied filters), so every control shows the
// filters the results were read with. Event and severity apply as soon as they change.
export function ReportFiltersForm({ filters }: { filters: ReportFilters }) {
  const eventOptions = filters.kind === "audit" ? auditEvents : events;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const [event, setEvent] = useState(filters.event ?? "any");
  const [severity, setSeverity] = useState(filters.severity ?? "any");
  const apply = (name: string, value: string) => {
    const form = formRef.current;
    if (form)
      startTransition(() => router.push(reportHref(form, [name, value])));
  };
  return (
    <form
      ref={formRef}
      action="/admin/reports"
      method="get"
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        startTransition(() => router.push(reportHref(form)));
      }}
      className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
    >
      <input type="hidden" name="kind" value={filters.kind} />
      <Field className="space-y-2">
        <FieldLabel htmlFor="report-event">Event</FieldLabel>
        <Select
          name="event"
          value={event}
          onValueChange={(value) => {
            setEvent(value);
            apply("event", value);
          }}
        >
          <SelectTrigger id="report-event" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">All events</SelectItem>
            {eventOptions.map((event) => (
              <SelectItem key={event} value={event}>
                <StateLabel value={event} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {filters.kind === "runtime" ? (
        <>
          <Field className="space-y-2">
            <FieldLabel htmlFor="report-severity">Severity</FieldLabel>
            <Select
              name="severity"
              value={severity}
              onValueChange={(value) => {
                setSeverity(value);
                apply("severity", value);
              }}
            >
              <SelectTrigger id="report-severity" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="any">All severities</SelectItem>
                {["info", "warn", "error"].map((severity) => (
                  <SelectItem key={severity} value={severity}>
                    <StateLabel value={severity} />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field className="space-y-2">
            <FieldLabel htmlFor="report-request">Request ID</FieldLabel>
            <Input
              id="report-request"
              name="requestId"
              defaultValue={filters.requestId}
              maxLength={36}
            />
          </Field>
        </>
      ) : (
        <>
          <Field className="space-y-2">
            <FieldLabel htmlFor="report-actor">Actor UID</FieldLabel>
            <Input
              id="report-actor"
              name="actorUid"
              defaultValue={filters.actorUid}
              maxLength={128}
            />
          </Field>
          <Field className="space-y-2">
            <FieldLabel htmlFor="report-target">Target UID</FieldLabel>
            <Input
              id="report-target"
              name="targetUid"
              defaultValue={filters.targetUid}
              maxLength={128}
            />
          </Field>
        </>
      )}
      <Field className="space-y-2">
        <FieldLabel htmlFor="report-from">From (UTC)</FieldLabel>
        <Input
          id="report-from"
          name="from"
          type="date"
          defaultValue={filters.from}
        />
      </Field>
      <Field className="space-y-2">
        <FieldLabel htmlFor="report-to">Through (UTC)</FieldLabel>
        <Input id="report-to" name="to" type="date" defaultValue={filters.to} />
      </Field>
      <div className="flex flex-wrap items-end gap-2">
        <Button type="submit" disabled={pending}>
          Apply filters
        </Button>
        <Button variant="outline" asChild>
          <Link href={`/admin/reports?kind=${filters.kind}`}>
            Clear filters
          </Link>
        </Button>
      </div>
    </form>
  );
}
