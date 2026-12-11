import { PageMessages } from "@/components/page-messages";
import { getFormatter } from "next-intl/server";
import { PageHeader } from "@/components/page-patterns";
import type { Metadata } from "next";
import Link from "next/link";
import { CircleAlert, CircleCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { adminPageSession } from "@/lib/server/admin-view";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { administratorDashboard } from "@/lib/server/reports";
import { operationsSummary } from "@/lib/server/operations";

export async function generateMetadata(): Promise<Metadata> {
  return { title: "Administration" };
}

type Level = "urgent" | "watch";
const levelBadge: Record<Level | "good", string> = {
  urgent: "bg-destructive/10 text-destructive dark:bg-destructive/20",
  watch: "bg-warning text-warning-foreground",
  good: "bg-success text-success-foreground",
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
  const attention: {
    level: Level;
    title: string;
    detail: string;
    href: `/admin/${string}`;
    action: string;
  }[] = [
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
  const state: Level | "good" =
    attention.length === 0 ? "good" : urgent ? "urgent" : "watch";

  const tiles: {
    label: string;
    value: string;
    detail: string;
    state: Level | "good";
    badge: string;
  }[] = [
    {
      label: "Background workers",
      value: `${workers.length - silent.length} of ${workers.length} reporting`,
      detail:
        silent.length === 0
          ? "Every enabled worker checked in."
          : "A worker that is silent does no work.",
      state: silent.length === 0 ? "good" : "urgent",
      badge: silent.length === 0 ? "Good" : "Check",
    },
    {
      label: "AI jobs",
      value: `${count(operations.queued)} in progress`,
      detail:
        operations.unresolved > 0
          ? `${count(operations.unresolved)} need a decision.`
          : "None need a decision.",
      state: operations.unresolved > 0 ? "urgent" : "good",
      badge: operations.unresolved > 0 ? "Check" : "Good",
    },
    {
      label: "Payments",
      value: `${count(operations.paymentPending)} waiting`,
      detail: "Payment notices not handled yet.",
      state: operations.paymentPending > 0 ? "watch" : "good",
      badge: operations.paymentPending > 0 ? "Watch" : "Good",
    },
    {
      label: "Errors · 24h",
      value: count(errors),
      detail: "Stored application errors.",
      state: errors > 0 ? "watch" : "good",
      badge: errors > 0 ? "Watch" : "Good",
    },
  ];

  return (
    <PageMessages path="/admin">
      <div className="page-stack">
        <PageHeader
          title="Overview"
          description="What is working and what needs you."
        />

        <section
          aria-labelledby="admin-status"
          className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
        >
          <Card className="justify-center">
            <CardContent className="flex items-center gap-4">
              <span
                className={cn(
                  "flex size-14 shrink-0 items-center justify-center rounded-full",
                  levelBadge[state],
                )}
              >
                {state === "good" ? (
                  <CircleCheck aria-hidden="true" className="size-7" />
                ) : (
                  <CircleAlert aria-hidden="true" className="size-7" />
                )}
              </span>
              <div className="min-w-0">
                <h2 id="admin-status" className="text-2xl font-semibold">
                  {attention.length === 0
                    ? "Everything is working"
                    : `${count(attention.length)} ${attention.length === 1 ? "thing needs" : "things need"} attention`}
                </h2>
                <p className="text-muted-foreground">
                  {attention.length === 0
                    ? "Workers, jobs and payments all look healthy."
                    : "The list shows the biggest problem first."}
                </p>
              </div>
            </CardContent>
          </Card>
          <Card className="gap-3">
            <CardHeader>
              <CardTitle>
                <h2 className="text-base font-semibold">Needs attention</h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {attention.length === 0 ? (
                <p className="text-muted-foreground">
                  Nothing right now. Problems appear here, biggest first.
                </p>
              ) : (
                <ul className="divide-y">
                  {attention.map(({ level, title, detail, href, action }) => (
                    <li
                      key={title}
                      className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0"
                    >
                      <Badge className={cn("w-16", levelBadge[level])}>
                        {level === "urgent" ? "Urgent" : "Watch"}
                      </Badge>
                      <span className="min-w-0 flex-1 basis-56">
                        <span className="block font-semibold">{title}</span>
                        <span className="block text-sm text-muted-foreground">
                          {detail}
                        </span>
                      </span>
                      <Link
                        href={href}
                        className="text-sm font-medium text-primary underline-offset-4 hover:underline"
                      >
                        {action}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </section>

        <section aria-labelledby="admin-health">
          <h2 id="admin-health" className="sr-only">
            Health
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {tiles.map(({ label, value, detail, state: tile, badge }) => (
              <Card key={label} className="gap-1 py-4">
                <CardContent>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm text-muted-foreground">
                      {label}
                    </span>
                    <Badge className={levelBadge[tile]}>{badge}</Badge>
                  </div>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">
                    {value}
                  </p>
                  <p className="text-sm text-muted-foreground">{detail}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        <section aria-labelledby="admin-metrics">
          <h2 id="admin-metrics" className="mb-2 text-base font-semibold">
            Accounts and changes
          </h2>
          <Card className="py-4">
            <CardContent>
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                {[
                  ["Application profiles", metrics.profiles],
                  ["Active admins", metrics.admins],
                  ["Suspended accounts", metrics.suspended],
                  ["Audited changes · 24h", metrics.auditedChanges],
                ].map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <dt className="text-sm text-muted-foreground">{label}</dt>
                    <dd className="break-all text-2xl tabular-nums">
                      {typeof value === "number" ? format.number(value) : value}
                    </dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>
          <p className="mt-2 text-sm text-muted-foreground">
            Profiles count accounts that have signed in at least once. Error
            totals include stored events only.
          </p>
        </section>
      </div>
    </PageMessages>
  );
}
