import { DateLabel } from "@/components/localized-value";
import { AdminStateLabel as StateLabel } from "@/components/admin-state-label";
import { PageMessages } from "@/components/page-messages";
import { AdminTabs } from "@/components/admin-tabs";
import { getFormatter } from "next-intl/server";
import { PageHeader, EmptyState, Notice } from "@/components/page-patterns";
import type { Metadata } from "next";
import Link from "next/link";
import { AppError } from "@/lib/auth-policy";
import { reportParameters, type ReportFilters } from "@/lib/contracts/reports";
import { administratorReports } from "@/lib/server/reports";
import { adminPageSession } from "@/lib/server/admin-view";
import { ReportFiltersForm } from "@/components/report-filters";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import {
  Card,
  CardAction,
  CardHeader,
  CardTitle,
  CardContent,
} from "@/components/ui/card";
import type { ReactNode } from "react";
import {
  Table,
  TableHeader,
  TableHead,
  TableBody,
  TableRow,
  TableCell,
} from "@/components/ui/table";

export async function generateMetadata(): Promise<Metadata> {
  return { title: "Reports" };
}
export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const labels: Record<string, string> = {
    role: "Role",
    status: "Status",
    displayName: "Display name",
    balance: "Balance",
    debt: "Debt",
  };
  const format = await getFormatter();
  const describe = (value?: Record<string, string | number>) => {
    const entries = Object.entries(value ?? {});
    if (!entries.length) return "—";
    return entries.map(([key, val], index) => (
      <span key={key}>
        {index > 0 && "; "}
        {labels[key] ?? key}:{" "}
        {typeof val === "number" ? (
          format.number(val)
        ) : (
          <StateLabel value={val} />
        )}
      </span>
    ));
  };
  const userLink = (uid?: string) =>
    uid ? (
      <Link
        className="font-mono underline"
        href={`/admin/users/${encodeURIComponent(uid)}`}
      >
        <bdi>{uid}</bdi>
      </Link>
    ) : (
      "—"
    );

  await adminPageSession();
  const raw = await searchParams;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value))
      for (const part of value) params.append(key, part);
    else if (value !== undefined) params.set(key, value);
  }
  const report = await administratorReports(reportParameters(params)).catch(
    (error: unknown) => {
      if (error instanceof AppError && error.code === "INVALID_REPORT_FILTER")
        return null;
      throw error;
    },
  );
  const filters: ReportFilters = report?.filters ?? {
    kind: params.get("kind") === "audit" ? "audit" : "runtime",
  };
  // The applied filters without paging; every link below starts from these.
  const applied = new URLSearchParams();
  for (const [key, value] of Object.entries(filters))
    if (value !== undefined && key !== "cursor" && key !== "page")
      applied.set(key, String(value));
  const reportHref = (change: Record<string, string | number | undefined>) => {
    const href = new URLSearchParams(applied);
    for (const [key, value] of Object.entries(change))
      if (value === undefined) href.delete(key);
      else href.set(key, String(value));
    return `/admin/reports?${href}`;
  };
  const filterNames: [keyof ReportFilters, string][] = [
    ["event", "Event"],
    ["severity", "Severity"],
    ["requestId", "Request ID"],
    ["actorUid", "Actor UID"],
    ["targetUid", "Target UID"],
    ["from", "From (UTC)"],
    ["to", "Through (UTC)"],
  ];
  const active = filterNames.filter(([key]) => filters[key] !== undefined);
  const page = report?.page ?? 1;
  const pageCount = report?.pageCount ?? 1;
  const pageLink = (
    label: ReactNode,
    target: number,
    show: boolean,
    props: { "aria-label"?: string; size?: "sm" | "icon-sm" } = {},
  ) => {
    const { size = "sm", ...named } = props;
    return show ? (
      <Button variant="outline" size={size} asChild>
        <Link
          href={reportHref({ page: target > 1 ? target : undefined })}
          {...named}
        >
          {label}
        </Link>
      </Button>
    ) : (
      <Button variant="outline" size={size} disabled {...named}>
        {label}
      </Button>
    );
  };
  // Totals for the applied filters; error and warning tiles open that severity.
  const stats: [string, number, string | undefined][] = report
    ? [
        ["Records", report.total, undefined],
        ...(report.kind === "runtime"
          ? ([
              ["Errors", report.errors, "error"],
              ["Warnings", report.warnings, "warn"],
            ] as [string, number, string][])
          : []),
      ]
    : [];
  return (
    <PageMessages path="/admin/reports">
      <div className="page-stack">
        {/* Title and tabs at the start; on wide screens the totals fill the other half,
            from the title's top to the tabs' bottom. Narrower screens put them under. */}
        <div className="grid gap-(--page-gap) lg:grid-cols-2">
          <div className="page-stack">
            <PageHeader
              title="Reports"
              description="Filter recorded application events and administrator changes."
            />
            <AdminTabs
              label="Report kinds"
              current={filters.kind}
              tabs={[
                {
                  id: "runtime",
                  label: "Runtime logs",
                  href: "/admin/reports?kind=runtime",
                },
                {
                  id: "audit",
                  label: "Admin audit",
                  href: "/admin/reports?kind=audit",
                },
              ]}
            />
          </div>
          {stats.length > 0 && (
            <section
              aria-label="Totals for the current filters"
              className="grid grid-cols-3 gap-3"
            >
              {stats.map(([label, value, severity]) => (
                <Card
                  key={label}
                  // One audit tile keeps a third of the width, at the end.
                  className={`h-full justify-between gap-2${stats.length === 1 ? " lg:col-start-3" : ""}`}
                >
                  <CardContent className="grid h-full grid-rows-[1fr_auto_1fr] justify-items-center gap-2 text-center">
                    <p className="self-start text-sm text-muted-foreground">
                      {label}
                    </p>
                    <p className="font-heading text-3xl font-semibold tabular-nums lg:text-4xl">
                      {severity && filters.severity !== severity ? (
                        <Link
                          className="underline-offset-4 hover:underline"
                          href={reportHref({ severity, page: undefined })}
                          aria-label={`${format.number(value)} ${label.toLowerCase()}: show only these`}
                        >
                          {format.number(value)}
                        </Link>
                      ) : (
                        format.number(value)
                      )}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </section>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          {filters.kind === "runtime"
            ? "Application events from the last 30 days."
            : "Permanent record of administrator changes."}
        </p>
        <Card>
          <CardHeader>
            <CardTitle>Filters</CardTitle>
          </CardHeader>
          <CardContent>
            <ReportFiltersForm
              key={JSON.stringify(filters)}
              filters={filters}
            />
          </CardContent>
        </Card>
        {!report && (
          <Notice
            tone="error"
            title="Check the report filters and date range."
          />
        )}
        {active.length > 0 && (
          <ul aria-label="Active filters" className="flex flex-wrap gap-2">
            {active.map(([key, name]) => {
              const value = String(filters[key]);
              return (
                <li key={key}>
                  <Badge variant="secondary" className="h-auto gap-1 py-1">
                    {name}:{" "}
                    {key === "event" || key === "severity" ? (
                      <StateLabel value={value} />
                    ) : (
                      <bdi className="break-all">{value}</bdi>
                    )}
                    <Link
                      href={reportHref({ [key]: undefined })}
                      aria-label={`Remove filter ${name}`}
                      className="rounded-full p-0.5 hover:bg-muted"
                    >
                      <XIcon className="size-3" aria-hidden />
                    </Link>
                  </Badge>
                </li>
              );
            })}
          </ul>
        )}
        {report && (
          <Card>
            <CardHeader>
              <CardTitle>
                {report.kind === "runtime"
                  ? "Runtime events"
                  : "Administrator audit"}
              </CardTitle>
              {!filters.cursor && (
                <CardAction>
                  <nav
                    aria-label="Pages, top"
                    className="flex items-center gap-1 text-sm"
                  >
                    {pageLink(
                      <ChevronLeft aria-hidden className="rtl:rotate-180" />,
                      page - 1,
                      page > 1,
                      { "aria-label": "Newer records", size: "icon-sm" },
                    )}
                    <span className="px-1 tabular-nums">
                      {format.number(page)} / {format.number(pageCount)}
                    </span>
                    {pageLink(
                      <ChevronRight aria-hidden className="rtl:rotate-180" />,
                      page + 1,
                      page < pageCount,
                      { "aria-label": "Older records", size: "icon-sm" },
                    )}
                  </nav>
                </CardAction>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              {report.rows.length ? (
                report.kind === "runtime" ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {[
                          "When (UTC)",
                          "Event",
                          "Severity",
                          "Status",
                          "Duration",
                          "Request ID",
                        ].map((title) => (
                          <TableHead key={title}>{title}</TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {report.rows.map((row) => (
                        <TableRow key={row.id}>
                          <TableCell>
                            <DateLabel value={row.timestamp} utc />
                          </TableCell>
                          <TableCell>
                            <StateLabel value={row.event} />
                          </TableCell>
                          <TableCell>
                            <StateLabel value={row.severity} />
                          </TableCell>
                          <TableCell>{row.status ?? "—"}</TableCell>
                          <TableCell>
                            {row.durationMs === undefined
                              ? "—"
                              : format.number(row.durationMs, {
                                  style: "unit",
                                  unit: "millisecond",
                                })}
                          </TableCell>
                          <TableCell>
                            <span className="text-xs font-mono">
                              {row.requestId ?? "—"}
                            </span>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {[
                          "When (UTC)",
                          "Event",
                          "Actor / target",
                          "Change and reason",
                        ].map((title) => (
                          <TableHead key={title}>{title}</TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {report.rows.map((row) => (
                        <TableRow key={row.id}>
                          <TableCell>
                            <DateLabel value={row.timestamp} utc />
                          </TableCell>
                          <TableCell>
                            <StateLabel value={row.event} />
                          </TableCell>
                          <TableCell>
                            <div className="min-w-40 max-w-56 break-all whitespace-normal text-xs">
                              <p>Actor: {userLink(row.actorUid)}</p>
                              <p>Target: {userLink(row.targetUid)}</p>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="min-w-48 max-w-80 space-y-2 break-words whitespace-normal text-xs">
                              <p>Before: {describe(row.before)}</p>
                              <p>After: {describe(row.after)}</p>
                              <p>{row.reason}</p>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )
              ) : (
                <EmptyState
                  title="No matching records."
                  description="Adjust the filters or return to the latest records."
                />
              )}
              <div className="border-t pt-4 text-sm">
                {filters.cursor ? (
                  // Older links that carry a cursor keep working.
                  <nav aria-label="Pages" className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <Link href={reportHref({})}>Latest records</Link>
                    </Button>
                    {report.nextCursor && (
                      <Button variant="outline" size="sm" asChild>
                        <Link href={reportHref({ cursor: report.nextCursor })}>
                          Older records
                        </Link>
                      </Button>
                    )}
                  </nav>
                ) : (
                  // Start: First, Newer; middle: the page; end: Older, Last. Where one
                  // line does not fit, the page label moves above the two link pairs.
                  <nav
                    aria-label="Pages"
                    className="grid grid-cols-2 items-center gap-2 min-[26rem]:grid-cols-[1fr_auto_1fr]"
                  >
                    <div className="flex gap-2">
                      {pageLink("First", 1, page > 1)}
                      {pageLink("Newer", page - 1, page > 1)}
                    </div>
                    <span
                      aria-current="page"
                      className="col-span-2 row-start-1 text-center whitespace-nowrap min-[26rem]:col-span-1 min-[26rem]:row-start-auto"
                    >
                      Page {format.number(page)} of {format.number(pageCount)}
                    </span>
                    <div className="flex justify-end gap-2">
                      {pageLink("Older", page + 1, page < pageCount)}
                      {pageLink("Last", pageCount, page < pageCount)}
                    </div>
                  </nav>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </PageMessages>
  );
}
