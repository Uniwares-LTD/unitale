import { adminPageSession } from "@/lib/server/admin-view";

// The shell swaps its side menu for the administrator pages on /admin.
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await adminPageSession();
  return <div data-admin>{children}</div>;
}
