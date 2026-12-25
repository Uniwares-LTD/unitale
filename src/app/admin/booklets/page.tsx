import Link from "next/link";
import { notFound } from "next/navigation";
import { Button } from "@/components/ui/button";
import { adminPageSession } from "@/lib/server/admin-view";
import { database } from "@/lib/server/mongo";
import { moduleEnabled } from "@/lib/project";
import { bookletAdminView } from "@/lib/server/booklets/admin";
import { PageHeader } from "@/components/page-patterns";
import { AdminBooklets } from "@/project/booklets/admin-booklets";

export const metadata = { title: "Booklets" };

export default async function Page() {
  if (!moduleEnabled("booklets")) notFound();
  const actor = await adminPageSession();
  const initial = await bookletAdminView(database(), actor);
  return (
    <div className="page-stack">
      <PageHeader
        title="Booklets"
        description="Set AI test modes, choose the package for new conversations and manage retry defaults for new productions."
        actions={
          <Button asChild variant="outline">
            <Link href="/admin/booklets/books" prefetch={false}>
              Open a user&apos;s book
            </Link>
          </Button>
        }
      />
      <AdminBooklets initial={initial} />
    </div>
  );
}
