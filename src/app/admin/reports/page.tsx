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
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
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
  const next = new URLSearchParams();
  for (const [key, value] of Object.entries(filters))
    if (value !== undefined && key !== "cursor") next.set(key, value);
  if (report?.nextCursor) next.set("cursor", report.nextCursor);
  return (
    <PageMessages path="/admin/reports">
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
        {report && (
          <Card>
            <CardHeader>
              <CardTitle>
                {report.kind === "runtime"
                  ? "Runtime events"
                  : "Administrator audit"}
              </CardTitle>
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
              <div className="flex flex-wrap gap-2">
                {filters.cursor && (
                  <Button variant="outline" asChild>
                    <Link
                      href={`/admin/reports?${new URLSearchParams([...next].filter(([key]) => key !== "cursor"))}`}
                    >
                      Latest records
                    </Link>
                  </Button>
                )}
                {report.nextCursor && (
                  <Button variant="outline" asChild>
                    <Link href={`/admin/reports?${next}`}>Older records</Link>
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </PageMessages>
  );
}
