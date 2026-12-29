"use client";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Wallet } from "lucide-react";
import { api } from "@/lib/client/api";
import { bookletBalanceSchema } from "../application-contract";

const changed = "unitale:credits-changed";
/**
 * Call when a paid start failed: the credits may be taken although no new Run followed
 * (a full queue, a lost answer), so the balance line reads them again.
 */
export function creditsMayHaveChanged() {
  window.dispatchEvent(new Event(changed));
}

/**
 * The credits a person can still spend, in view the whole time a book is made (#251).
 * Read once per visit, then only when it may have changed: a new Run (`chargeKey`; every
 * charge starts one), a paid start that failed, and a return to the tab, for example
 * from buying credits. Never on a timer or with the conversation's polling.
 */
export function CreditBalance({ chargeKey }: { chargeKey: string | null }) {
  const t = useTranslations("ui");
  const [value, setValue] = useState<number | "failed" | null>(null);
  useEffect(() => {
    // Only the newest read counts: an older answer may be from before the charge.
    let latest = 0;
    const load = () => {
      const turn = ++latest;
      api("/api/booklets?section=balance", bookletBalanceSchema).then(
        (result) => turn === latest && setValue(result.availableCredits),
        // Never leave a number that may be out of date.
        () => turn === latest && setValue("failed"),
      );
    };
    const onVisible = () => {
      if (!document.hidden) load();
    };
    load();
    window.addEventListener(changed, load);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      latest = -1;
      window.removeEventListener(changed, load);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [chargeKey]);

  return (
    <p
      data-slot="credit-balance"
      aria-live="polite"
      aria-atomic="true"
      // Keeps its line while the first read is on its way, so nothing below moves.
      className="flex min-h-6 items-center justify-center gap-1.5 text-supporting text-muted-foreground"
    >
      {value !== null && (
        <>
          <Wallet aria-hidden="true" className="size-4 shrink-0" />
          <span>
            {value === "failed"
              ? t("m55d09d2c3ba5")
              : t("m601bab3b11a6", { credits: value })}
          </span>
        </>
      )}
    </p>
  );
}
