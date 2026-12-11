import Link from "next/link";
import { Button } from "@/components/ui/button";

/** Link tabs for one administrator page. The current tab comes from the URL. */
export function AdminTabs({
  label,
  current,
  tabs,
}: {
  label: string;
  current: string;
  tabs: { id: string; label: string; href: string }[];
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-2">
      {tabs.map((tab) => (
        <Button
          key={tab.id}
          asChild
          size="sm"
          variant={tab.id === current ? "default" : "outline"}
        >
          <Link
            href={tab.href}
            aria-current={tab.id === current ? "page" : undefined}
          >
            {tab.label}
          </Link>
        </Button>
      ))}
    </nav>
  );
}
