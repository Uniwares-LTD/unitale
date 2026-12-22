import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";
import { AdminStateLabel as StateLabel } from "@/components/admin-state-label";
import { PageMessages } from "@/components/page-messages";
import { Notice, PageHeader } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import { AppError } from "@/lib/auth-policy";
import { moduleEnabled } from "@/lib/project";
import { adminPageSession } from "@/lib/server/admin-view";
import { adminBookletView } from "@/lib/server/booklets/admin-books";
import { database } from "@/lib/server/mongo";
import { AdminBookHistory } from "@/project/booklets/admin-book-history";
import { AdminBookView } from "@/project/booklets/admin-book-view";

export const metadata: Metadata = { title: "Booklet (read-only)" };

// Each render is one audited opening (#228): the list links without prefetch.
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ productionId: string }>;
  searchParams: Promise<{ reason?: string | string[] }>;
}) {
  if (!moduleEnabled("booklets")) notFound();
  const actor = await adminPageSession();
  const { productionId } = await params;
  const { reason: raw } = await searchParams;
  const { ownerId, reason, conversation, history } = await adminBookletView(
    database(),
    actor,
    productionId,
    typeof raw === "string" ? raw : null,
  ).catch((error) => {
    if (error instanceof AppError && error.status === 404) notFound();
    throw error;
  });
  const owner = encodeURIComponent(ownerId);
  return (
    <PageMessages path="/admin/booklets/books/[productionId]">
      <div className="max-w-3xl page-stack">
        <Button variant="ghost" asChild className="-ms-3 w-fit">
          <Link href="/admin/booklets/books">
            <ArrowLeft aria-hidden="true" className="rtl:rotate-180" />
            All booklet books
          </Link>
        </Button>
        <PageHeader
          title={conversation.title}
          description="Read-only. Nothing on this page changes, continues, charges or retries the owner's book."
        />
        <Notice tone="info" title="This opening was recorded">
          Reason: “{reason}”. See it in the owner&apos;s{" "}
          <Link
            className="underline underline-offset-4"
            href={`/admin/reports?kind=audit&targetUid=${owner}`}
          >
            admin history
          </Link>
          .
        </Notice>
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">Owner</dt>
          <dd className="min-w-0 break-all">
            <Link
              className="underline-offset-4 hover:underline"
              href={`/admin/users/${owner}`}
            >
              <bdi>{ownerId}</bdi>
            </Link>
          </dd>
          <dt className="text-muted-foreground">Production</dt>
          <dd className="min-w-0 font-mono text-xs break-all">
            <bdi>{conversation.productionId}</bdi>
          </dd>
          <dt className="text-muted-foreground">State</dt>
          <dd>
            <StateLabel value={conversation.state} />
            {conversation.completed && conversation.state !== "completed"
              ? " · finished"
              : ""}
          </dd>
          <dt className="text-muted-foreground">Book language</dt>
          <dd>
            <bdi>{conversation.language}</bdi>
          </dd>
        </dl>
        <AdminBookHistory
          history={history}
          pause={conversation.pause}
          pauseReason={conversation.pauseReason}
        />
        <h2 className="text-lg font-semibold">The book as the owner sees it</h2>
        {/* The admin frame stays English; the book keeps its own direction. */}
        <div
          lang={conversation.language}
          dir={
            conversation.reader?.direction ??
            (conversation.language === "ar" ? "rtl" : "ltr")
          }
        >
          <AdminBookView data={conversation} />
        </div>
      </div>
    </PageMessages>
  );
}
