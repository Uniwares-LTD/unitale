import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { PageMessages } from "@/components/page-messages";
import { moduleEnabled } from "@/lib/project";
import { pageSession } from "@/lib/server/session";
import { requestBookletApplication } from "@/lib/server/booklets/application-request";
import { BookLibrary } from "@/project/booklets/book-library";
import { sizedPictureUrl } from "@/project/booklets/picture-sizes";

/** Bounds one library render to 10 picker pages (200 books). */
const maxPages = 10;

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations("ui"))("m1ad84286274b") };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ search?: string; pages?: string }>;
}) {
  if (!moduleEnabled("runs") || !moduleEnabled("booklets")) notFound();
  const app = requestBookletApplication(await pageSession());
  const query = await searchParams;
  const search =
    typeof query.search === "string" ? query.search.slice(0, 80) : "";
  // "More books" asks for one more page; earlier pages stay on screen.
  const pages = Math.min(
    Math.max(Number.parseInt(String(query.pages), 10) || 1, 1),
    maxPages,
  );
  const rows = [];
  let next: string | null = null;
  for (let index = 0; index < pages; index++) {
    const page = await app.picker({ search, cursor: next });
    rows.push(...page.rows);
    next = page.next;
    if (!next) break;
  }
  // The picker bounds each page and checks ownership. One summary read gives
  // every book's title, status and cover, with one query per kind (#64).
  const summary = await app.library(rows.map((row) => row.id));
  const books = rows.flatMap((row) => {
    const book = summary.get(row.id);
    return book
      ? [
          {
            ...row,
            // T1: the approved story title once one exists, else the idea text.
            title: book.title,
            completed: book.completed,
            status: book.status,
            locks: book.locks,
            simulated: book.simulated,
            cover: book.coverAssetId
              ? sizedPictureUrl(
                  `/api/booklets/${encodeURIComponent(row.id)}/assets/${encodeURIComponent(book.coverAssetId)}`,
                  480,
                )
              : null,
          },
        ]
      : [];
  });
  return (
    <PageMessages path="/books">
      <BookLibrary
        books={books}
        // Also during a search: a book deleted from the results is said to be here.
        deleted={await app.deletedBooks()}
        search={search}
        nextPages={next && pages < maxPages ? pages + 1 : null}
      />
    </PageMessages>
  );
}
