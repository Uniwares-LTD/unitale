import { adminPageSession } from "@/lib/server/admin-view";
import { database } from "@/lib/server/mongo";
import { commerceAdminView } from "@/lib/server/commerce/admin";
import { extensionProductTypes } from "@/lib/server/extensions";
import { serverExtensions } from "@/project/server";
import { moduleEnabled } from "@/lib/project";
import { PageHeader } from "@/components/page-patterns";
import { AdminCommerce } from "@/components/commerce/admin-commerce";
export const metadata = { title: "Commerce" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ section?: string; uid?: string }>;
}) {
  const { section, uid } = await searchParams;
  const actor = await adminPageSession();
  const initial = await commerceAdminView(
    database(),
    actor,
    extensionProductTypes(serverExtensions, moduleEnabled),
    { section, uid },
  );
  return (
    <div className="page-stack">
      <PageHeader
        title="Commerce"
        description="Manage purchase offers, consumption products, coupons and their published versions."
      />
      <AdminCommerce initial={initial} initialUid={uid} />
    </div>
  );
}
