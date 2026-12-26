import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { PageMessages } from "@/components/page-messages";
import { EmptyState, PageHeader } from "@/components/page-patterns";
import { DateLabel } from "@/components/localized-value";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { moduleEnabled } from "@/lib/project";
import { adminPageSession } from "@/lib/server/admin-view";
import {
  adminBookletList,
  defaultViewReason,
} from "@/lib/server/booklets/admin-books";
import { database } from "@/lib/server/mongo";

export const metadata: Metadata = { title: "Booklet books" };

const text = (value: string | string[] | undefined) =>
  typeof value === "string" ? value.trim() : "";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!moduleEnabled("booklets")) notFound();
  const actor = await adminPageSession();
  const params = await searchParams;
  const reason = text(params.reason).slice(0, 200);
  const { filters, rows, limit } = await adminBookletList(database(), actor, {
    owner: text(params.owner).slice(0, 128) || undefined,
    book: text(params.book).slice(0, 128) || undefined,
  });
  return (
    <PageMessages path="/admin/booklets/books">
      <div className="page-stack">
        <PageHeader
          title="Booklet books"
          description="Open a user's book read-only. Each opening is recorded in Reports with your reason."
        />
        <form
          id="book-search"
          method="get"
          className="grid max-w-3xl gap-3 sm:grid-cols-2"
        >
          <Field className="min-w-0">
            <FieldLabel htmlFor="book-owner">Owner UID</FieldLabel>
            <Input
              id="book-owner"
              name="owner"
              defaultValue={filters.owner ?? ""}
              maxLength={128}
              dir="ltr"
            />
          </Field>
          <Field className="min-w-0">
            <FieldLabel htmlFor="book-id">Book or production ID</FieldLabel>
            <Input
              id="book-id"
              name="book"
              defaultValue={filters.book ?? ""}
              maxLength={128}
              dir="ltr"
            />
          </Field>
          <Field className="min-w-0 sm:col-span-2">
            <FieldLabel htmlFor="view-reason">
              Reason for viewing (optional)
            </FieldLabel>
            <Input
              id="view-reason"
              name="reason"
              defaultValue={reason}
              placeholder={defaultViewReason}
              maxLength={200}
            />
            <FieldDescription>
              Saved with each book you open from this list. Without one, “
              {defaultViewReason}” is recorded.
            </FieldDescription>
          </Field>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit">Search</Button>
            <Button variant="outline" asChild>
              <Link href="/admin/booklets/books">Clear</Link>
            </Button>
          </div>
        </form>
        {rows.length ? (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Book</TableHead>
                  <TableHead className="hidden md:table-cell">Owner</TableHead>
                  <TableHead className="hidden md:table-cell">
                    Updated
                  </TableHead>
                  <TableHead>
                    <span className="sr-only">Open</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.bookId}>
                    <TableCell className="max-w-72 whitespace-normal break-words">
                      <p className="font-medium">
                        <bdi>{row.title}</bdi>
                      </p>
                      <p
                        className="font-mono text-xs text-muted-foreground"
                        title={row.productionId}
                      >
                        <bdi>
                          {row.productionId.length > 16
                            ? `${row.productionId.slice(0, 16)}…`
                            : row.productionId}
                        </bdi>
                      </p>
                      {/* Phones fold owner and date under the title. */}
                      <p className="mt-1 break-all text-xs text-muted-foreground md:hidden">
                        Owner <bdi>{row.ownerId}</bdi>
                        {" · "}
                        {row.updatedAt ? (
                          <DateLabel value={row.updatedAt} />
                        ) : (
                          "—"
                        )}
                      </p>
                    </TableCell>
                    <TableCell className="hidden max-w-48 break-all whitespace-normal md:table-cell">
                      <Link
                        className="underline-offset-4 hover:underline"
                        href={`/admin/users/${encodeURIComponent(row.ownerId)}`}
                      >
                        <bdi>{row.ownerId}</bdi>
                      </Link>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      {row.updatedAt ? (
                        <DateLabel value={row.updatedAt} />
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell>
                      {/* Submits the form above to this book, so the reason typed there
                          is recorded without pressing Search first. Nothing prefetches
                          a submit: only a deliberate opening is audited. */}
                      <Button
                        type="submit"
                        form="book-search"
                        formAction={`/admin/booklets/books/${encodeURIComponent(row.productionId)}`}
                        variant="outline"
                        size="sm"
                      >
                        Open read-only
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {rows.length === limit && (
              <p className="text-sm text-muted-foreground">
                Showing the {limit} books with the newest start, new version or
                page change. Filter by owner or ID to find others.
              </p>
            )}
          </>
        ) : filters.owner || filters.book ? (
          <EmptyState
            title="No matching books."
            description="Check the owner UID or the book or production ID."
          />
        ) : (
          <EmptyState
            title="No books yet."
            description="Books appear here once users start creating them."
          />
        )}
      </div>
    </PageMessages>
  );
}
