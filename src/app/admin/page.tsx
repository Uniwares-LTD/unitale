import { PageMessages } from "@/components/page-messages";
import { getFormatter } from "next-intl/server";
import { PageHeader } from "@/components/page-patterns";
import type { Metadata } from "next";
import Link from "next/link";
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { adminPageSession } from "@/lib/server/admin-view";
import { Card, CardContent } from "@/components/ui/card";
import { HelpTip } from "@/components/runs/admin-editors";
import { administratorDashboard } from "@/lib/server/reports";
import { operationsSummary } from "@/lib/server/operations";

export async function generateMetadata(): Promise<Metadata> {
  return { title: "Administration" };
}

type Level = "urgent" | "watch";
type State = Level | "good";
type Href = `/admin/${string}`;
const levelBadge: Record<State, string> = {
  urgent: "bg-destructive/10 text-destructive dark:bg-destructive/20",
  watch: "bg-warning text-warning-foreground",
  good: "bg-success text-success-foreground",
};

/** One health area of the application. */
type Area = {
  key: string;
  label: string;
  value: string;
  unit: string;
  sentence: string;
  state: State;
  href: Href;
  action: string;
};
type Attention = {
  level: Level;
  title: string;
  detail: string;
  href: Href;
  action: string;
};
type Metric = { label: string; value: string };
type Model = {
  state: State;
  headline: string;
  subline: string;
  areas: Area[];
  attention: Attention[];
  metrics: Metric[];
  footnote: string;
};

export default async function AdminPage() {
  await adminPageSession();
  const format = await getFormatter();
  const [metrics, operations] = await Promise.all([
    administratorDashboard(),
    operationsSummary(),
  ]);
  const count = (value: number) => format.number(value);
  const errors =
    typeof metrics.runtimeErrors === "number" ? metrics.runtimeErrors : 0;
  const workers = operations.workers.filter(({ enabled }) => enabled);
  const silent = workers.filter(({ healthy }) => !healthy);

  // Biggest first. Each line says what is wrong and where to fix it.
  const attention: Attention[] = [
    ...silent.map(({ kind }) => ({
      level: "urgent" as const,
      title: `The ${kind === "ai" ? "AI" : "payment"} worker is not reporting`,
      detail:
        kind === "ai"
          ? "AI jobs wait until it is running again."
          : "Payments are not processed until it is running again.",
      href: "/admin/operations" as const,
      action: "Open Operations",
    })),
    ...(operations.unresolved > 0
      ? [
          {
            level: "urgent" as const,
            title: `${count(operations.unresolved)} AI ${operations.unresolved === 1 ? "job needs" : "jobs need"} a decision`,
            detail: "They stopped part way and wait for an administrator.",
            href: "/admin/ai" as const,
            action: "Open AI operations",
          },
        ]
      : []),
    ...(operations.paymentPending > 0
      ? [
          {
            level: "watch" as const,
            title: `${count(operations.paymentPending)} payment ${operations.paymentPending === 1 ? "notice is" : "notices are"} waiting`,
            detail: "The payment worker has not handled them yet.",
            href: "/admin/operations?tab=payments" as const,
            action: "Open Operations",
          },
        ]
      : []),
    ...(errors > 0
      ? [
          {
            level: "watch" as const,
            title: `${count(errors)} ${errors === 1 ? "error" : "errors"} recorded in the last 24 hours`,
            detail: "Read them to see whether people were affected.",
            href: "/admin/reports?severity=error" as const,
            action: "Open Reports",
          },
        ]
      : []),
  ];
  const urgent = attention.some(({ level }) => level === "urgent");
  const state: State =
    attention.length === 0 ? "good" : urgent ? "urgent" : "watch";

  const areas: Area[] = [
    {
      key: "workers",
      label: "Background workers",
      value: `${count(workers.length - silent.length)} of ${count(workers.length)}`,
      unit: "reporting",
      sentence:
        silent.length === 0
          ? "Every enabled worker checked in."
          : `${silent.map(({ kind }) => (kind === "ai" ? "The AI worker" : "The payment worker")).join(" and ")} stopped reporting.`,
      state: silent.length === 0 ? "good" : "urgent",
      href: "/admin/operations",
      action: "Operations",
    },
    {
      key: "ai",
      label: "AI jobs",
      value: count(operations.queued),
      unit: "in progress",
      sentence:
        operations.unresolved > 0
          ? `${count(operations.unresolved)} need a decision.`
          : "None need a decision.",
      state: operations.unresolved > 0 ? "urgent" : "good",
      href: "/admin/ai",
      action: "AI operations",
    },
    {
      key: "payments",
      label: "Payments",
      value: count(operations.paymentPending),
      unit: "waiting",
      sentence:
        operations.paymentPending > 0
          ? "Payment notices the worker has not handled yet."
          : "Every payment notice is handled.",
      state: operations.paymentPending > 0 ? "watch" : "good",
      href: "/admin/operations?tab=payments",
      action: "Payments",
    },
    {
      key: "errors",
      label: "Errors",
      value: count(errors),
      unit: "in 24 hours",
      sentence: errors > 0 ? "Stored application errors." : "No stored errors.",
      state: errors > 0 ? "watch" : "good",
      href: "/admin/reports?severity=error",
      action: "Reports",
    },
  ];

  const model: Model = {
    state,
    headline:
      attention.length === 0
        ? "Everything is working"
        : `${count(attention.length)} ${attention.length === 1 ? "thing needs" : "things need"} attention`,
    subline:
      attention.length === 0
        ? "Workers, jobs and payments all look healthy."
        : "The biggest problem is first.",
    areas,
    attention,
    metrics: [
      ["Application profiles", metrics.profiles],
      ["Active admins", metrics.admins],
      ["Suspended accounts", metrics.suspended],
      ["Audited changes · 24h", metrics.auditedChanges],
    ].map(([label, value]) => ({
      label: String(label),
      value: typeof value === "number" ? format.number(value) : String(value),
    })),
    footnote:
      "Profiles count accounts that have signed in at least once. Error totals include stored events only.",
  };

  return (
    <PageMessages path="/admin">
      <div className="page-stack">
        <PageHeader
          title="Overview"
          description="What is working and what needs you."
        />
        <OverviewBody model={model} />
      </div>
    </PageMessages>
  );
}

function StatusIcon({
  state,
  className,
}: {
  state: State;
  className?: string;
}) {
  const Icon =
    state === "good"
      ? CircleCheck
      : state === "urgent"
        ? CircleAlert
        : TriangleAlert;
  // The badge colour pairs keep the icon readable on light, dark and glass.
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full p-1",
        levelBadge[state],
      )}
    >
      <Icon aria-hidden="true" className={className} />
    </span>
  );
}

/** Status line plus the problem list, or a calm empty state. */
function ProblemsPanel({ model }: { model: Model }) {
  return (
    <section aria-labelledby="admin-status">
      <div className="mb-3 flex items-center gap-2">
        <h2
          id="admin-status"
          className="flex items-center gap-2 text-lg font-semibold"
        >
          <StatusIcon state={model.state} className="size-4" />
          {model.headline}
        </h2>
        <HelpTip label={model.headline}>{model.subline}</HelpTip>
      </div>
      {model.attention.length === 0 ? (
        <Card className="py-0">
          <CardContent className="flex flex-col items-center gap-2 py-8 text-center">
            <StatusIcon state="good" className="size-7" />
            <p className="font-semibold">Nothing needs you right now</p>
            <p className="max-w-sm text-sm text-muted-foreground">
              When a worker stops, a job needs a decision, a payment waits or an
              error is stored, it shows here with a link to fix it.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card className="py-0">
          <ul className="divide-y">
            {model.attention.map(({ level, title, detail, href, action }) => (
              <li key={title} className="flex items-start gap-3 p-4">
                <StatusIcon state={level} className="size-5" />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{title}</span>
                  <span className="block text-sm text-muted-foreground">
                    {detail}
                  </span>
                </span>
                <Link
                  href={href}
                  className="shrink-0 rounded-md px-3 py-1 text-sm font-medium ring-1 ring-foreground/15 hover:bg-muted"
                >
                  {action}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}

function SectionTitle({
  id,
  children,
  help,
}: {
  id: string;
  children: string;
  help?: string;
}) {
  // The help button sits beside the heading so it is not part of its name.
  return (
    <div className="mb-3 flex items-center gap-1">
      <h2 id={id} className="text-lg font-semibold">
        {children}
      </h2>
      {help && <HelpTip label={children}>{help}</HelpTip>}
    </div>
  );
}

/** A large, clickable health tile; problem tiles get a coloured edge. */
function HealthTile({ area }: { area: Area }) {
  return (
    <Link
      href={area.href}
      className={cn(
        "flex h-full flex-col gap-1 rounded-xl bg-card p-4 ring-1 ring-foreground/10 hover:bg-muted/40",
        area.state === "urgent" && "ring-2 ring-destructive/60",
        area.state === "watch" && "ring-2 ring-warning",
      )}
    >
      {/* Two label lines on phones keep every number on one row. */}
      <span className="flex min-h-[2lh] items-start gap-2 sm:min-h-0">
        <StatusIcon state={area.state} className="size-4" />
        <span className="text-sm font-medium">{area.label}</span>
      </span>
      <span className="mt-2 text-3xl font-semibold tabular-nums">
        {area.value}
      </span>
      <span className="text-sm text-muted-foreground">{area.unit}</span>
      <span className="mt-auto pt-2 text-sm text-muted-foreground">
        {area.sentence}
      </span>
    </Link>
  );
}

function MetricTile({ metric }: { metric: Metric }) {
  return (
    <div className="min-w-0 rounded-xl bg-muted/60 p-4">
      <dt className="min-h-[2lh] text-sm text-muted-foreground sm:min-h-0">
        {metric.label}
      </dt>
      <dd className="mt-1 text-3xl font-semibold tabular-nums">
        {metric.value}
      </dd>
    </div>
  );
}

/** Problems on the left; health and account tiles on the right. */
function OverviewBody({ model }: { model: Model }) {
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <ProblemsPanel model={model} />
      <div className="space-y-8">
        <section aria-labelledby="admin-health">
          <SectionTitle id="admin-health">Health</SectionTitle>
          <div className="grid auto-rows-fr grid-cols-2 gap-3">
            {model.areas.map((area) => (
              <HealthTile key={area.key} area={area} />
            ))}
          </div>
        </section>
        <section aria-labelledby="admin-metrics">
          <SectionTitle id="admin-metrics" help={model.footnote}>
            Accounts and changes
          </SectionTitle>
          <dl className="grid grid-cols-2 gap-3">
            {model.metrics.map((metric) => (
              <MetricTile key={metric.label} metric={metric} />
            ))}
          </dl>
        </section>
      </div>
    </div>
  );
}
