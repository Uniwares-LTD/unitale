import { useTranslations } from "next-intl";
import { StatusBadge } from "@/components/status-badge";

/** Marks a part the app simulated. Real and unknown parts never carry it. */
export function TestBadge({ book = false }: { book?: boolean }) {
  const t = useTranslations("ui");
  return (
    <StatusBadge tone="warning">
      {book ? t("m3e30f737b305") : t("m2549bc859cd7")}
      <span className="sr-only">. {t("mfb67893d9881")}</span>
    </StatusBadge>
  );
}
