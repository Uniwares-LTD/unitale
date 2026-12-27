import Link from "next/link";
import { getFormatter, getTranslations } from "next-intl/server";
import {
  BookOpen,
  CopyPlus,
  LoaderCircle,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DeleteBook, RestoreBook } from "./delete-book";
import { TestBadge } from "./test-badge";
import { ResultImage } from "@/components/media-fallback";
import { StatusBadge } from "@/components/status-badge";
import {
  deleteBlock,
  type BookletChangeLocks,
  type BookletLibraryStatus,
} from "./application-contract";

export async function BookLibrary({
  books,
  deleted,
  search,
  nextPages,
}: {
  books: {
    id: string;
    title: string;
    completed: boolean;
    /** Needs an answer, working, ready, paused (expired or stopped) or in progress. */
    status: BookletLibraryStatus;
    /** Why "Edit pages" or "Start a new version" is closed now (#41). */
    locks: BookletChangeLocks;
    cover: string | null;
    /** Any part of the book was made without real AI. */
    simulated: boolean;
  }[];
  /** Deleted books that can still be brought back (#325). */
  deleted: { id: string; title: string; recoverUntil: Date }[];
  search: string;
  /** Page count for "More books"; null when everything is shown. */
  nextPages: number | null;
}) {
  const t = await getTranslations("ui");
  const format = await getFormatter();
  const more = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(nextPages ? { pages: String(nextPages) } : {}),
  });
  return (
    <div className="mx-auto max-w-5xl space-y-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-lg space-y-3">
          <p className="text-label text-muted-foreground">Unitale</p>
          <h1
            id="library-title"
            tabIndex={-1}
            className="font-heading text-page-title outline-none"
          >
            {t("m1ad84286274b")}
          </h1>
          <p className="text-body text-muted-foreground">
            {t("m93d6c7a1115c")}
          </p>
        </div>
        <Button asChild className="min-h-11 rounded-full">
          <Link href="/books/new">
            <Plus aria-hidden="true" />
            {t("ma0c29655f13c")}
          </Link>
        </Button>
      </header>
      <form action="/books" className="flex max-w-xl items-center gap-2">
        <label htmlFor="library-search" className="sr-only">
          {t("mbb8b8340acfa")}
        </label>
        <Input
          id="library-search"
          name="search"
          defaultValue={search}
          maxLength={80}
          // Typed text sets its own direction (Arabic in the English page, and back);
          // the empty box keeps the page direction so its hint stays on the start side.
          dir="auto"
          placeholder={t("mbb8b8340acfa")}
          className="min-h-11 rounded-full placeholder-shown:[direction:inherit]"
        />
        <Button
          type="submit"
          variant="outline"
          size="icon"
          className="size-11 shrink-0 rounded-full"
          aria-label={t("mbb8b8340acfa")}
        >
          <Search aria-hidden="true" />
        </Button>
      </form>
      {books.length ? (
        <ul className="grid gap-6 min-[600px]:grid-cols-2 lg:grid-cols-3">
          {books.map((book) => (
            <li
              key={book.id}
              className="flex flex-col overflow-hidden rounded-(--x-unitale-radius-card) bg-card shadow-sm transition-shadow hover:shadow-md"
            >
              <Link
                href={`/books/${encodeURIComponent(book.id)}`}
                className="group flex flex-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset min-[600px]:block"
              >
                {/* Phones: a small cover beside the title so several books fit on
                    one screen; it stretches with a long title, so no strip shows. */}
                <div className="flex min-h-32 w-24 shrink-0 self-stretch items-center justify-center overflow-hidden bg-muted/30 p-2 min-[600px]:aspect-[4/3] min-[600px]:h-auto min-[600px]:w-auto min-[600px]:p-5">
                  {book.cover ? (
                    <ResultImage
                      src={book.cover}
                      alt={book.title}
                      width={256}
                      height={384}
                      unoptimized
                      className="h-full w-auto rounded-sm object-contain shadow-md"
                    />
                  ) : (
                    <BookOpen
                      className="size-10 text-muted-foreground min-[600px]:size-16"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1 p-4 min-[600px]:space-y-2 min-[600px]:p-5">
                  {/* L4: a question waiting for the owner and work in progress
                      are told apart by text and icon, not colour alone. */}
                  {book.status === "needs-answer" ? (
                    <StatusBadge tone="info" icon={MessageCircleQuestion}>
                      {t("m84ec74aa1a91")}
                    </StatusBadge>
                  ) : book.status === "working" ? (
                    <StatusBadge tone="neutral" icon={LoaderCircle}>
                      {t("ma92f0449a9f7")}
                    </StatusBadge>
                  ) : (
                    <p className="text-caption text-muted-foreground">
                      {book.status === "ready"
                        ? t("me87c89d0003f")
                        : book.status === "paused"
                          ? t("me159b06187d3")
                          : t("mc1f88e9d6c41")}
                    </p>
                  )}
                  {book.simulated && <TestBadge book />}
                  <h2
                    dir="auto"
                    className="font-heading text-card-title [overflow-wrap:anywhere]"
                  >
                    {book.title}
                  </h2>
                  <p className="pt-1 text-supporting text-primary min-[600px]:pt-2">
                    {book.status === "needs-answer"
                      ? t("ma1afd234b854")
                      : book.status === "working"
                        ? t("md1636c646e66")
                        : book.status === "ready"
                          ? t("m920487473fe6")
                          : book.status === "paused"
                            ? t("mf7a90ea11a44")
                            : t("mb82ec4ab9b03")}
                  </p>
                </div>
              </Link>
              <div className="border-t border-border/60">
                <div className="flex flex-wrap">
                  {/* R06: two distinct paths into Book details. Page edits keep
                      the locked story; a new version is paid and keeps this book. */}
                  {book.completed &&
                    (
                      [
                        ["pages", Pencil, t("md5c7795879e8")],
                        ["version", CopyPlus, t("ma83d593f65b9")],
                      ] as const
                    ).map(([hint, Icon, label]) => {
                      const className =
                        "flex min-h-11 flex-1 items-center gap-2 px-4 text-supporting whitespace-nowrap text-muted-foreground outline-none min-[600px]:px-5";
                      const content = (
                        <>
                          <Icon aria-hidden="true" className="size-4" />
                          {label}
                          <span className="sr-only">
                            : <bdi>{book.title}</bdi>
                          </span>
                        </>
                      );
                      // #41: a closed path stays visible, with its reason.
                      return book.locks[hint] ? (
                        <span
                          key={hint}
                          role="link"
                          aria-disabled="true"
                          aria-describedby={`book-lock-${book.id}`}
                          className={`${className} opacity-50`}
                        >
                          {content}
                        </span>
                      ) : (
                        <Link
                          key={hint}
                          href={`/books/${encodeURIComponent(book.id)}?details=${hint}`}
                          className={`${className} hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`}
                        >
                          {content}
                        </Link>
                      );
                    })}
                  <DeleteBook
                    id={book.id}
                    title={book.title}
                    blocked={deleteBlock(book.status)}
                  />
                </div>
                {book.completed && (book.locks.pages || book.locks.version) && (
                  <p
                    id={`book-lock-${book.id}`}
                    className="px-4 pb-3 text-caption text-muted-foreground min-[600px]:px-5"
                  >
                    {book.locks.pages === "newer-version" ||
                    book.locks.version === "newer-version"
                      ? t("m4023863988ff")
                      : book.status === "paused"
                        ? // G23: a stopped change waits for the creator, not for work.
                          t("mf177fc2506db")
                        : t("mba170f4811a0")}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="rounded-(--x-unitale-radius-card) bg-muted/20 px-6 py-12 text-center">
          <BookOpen
            className="mx-auto mb-4 size-10 text-muted-foreground"
            aria-hidden="true"
          />
          <h2 className="font-heading text-section-title">
            {search ? t("m1ec415261fe5") : t("mf8806e8297c6")}
          </h2>
          {search && (
            <>
              <p className="mt-3 text-body text-muted-foreground">
                {t("m8d9a6f305128")}
              </p>
              <Button
                asChild
                variant="outline"
                className="mt-6 min-h-11 rounded-full"
              >
                <Link href="/books">
                  <X aria-hidden="true" />
                  {t("m3b7ea51793e9")}
                </Link>
              </Button>
            </>
          )}
        </div>
      )}
      {nextPages && (
        <Button asChild variant="outline" className="min-h-11">
          <Link href={`/books?${more}`} scroll={false}>
            {t("mc309b48f250f")}
          </Link>
        </Button>
      )}
      {deleted.length > 0 && (
        <section
          aria-labelledby="recently-deleted"
          className="space-y-4 border-t border-border/60 pt-8"
        >
          <h2 id="recently-deleted" className="font-heading text-section-title">
            {t("m90a0c00f7933")}
          </h2>
          <ul className="divide-y divide-border/60">
            {deleted.map((book) => (
              <li
                key={book.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p dir="auto" className="text-body [overflow-wrap:anywhere]">
                    {book.title}
                  </p>
                  <p className="text-caption text-muted-foreground">
                    {t("m910a4a2fff5f", {
                      date: format.dateTime(book.recoverUntil, {
                        dateStyle: "long",
                      }),
                    })}
                  </p>
                </div>
                <RestoreBook id={book.id} title={book.title} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
