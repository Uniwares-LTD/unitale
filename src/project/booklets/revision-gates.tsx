"use client";

import { useTranslations } from "next-intl";
import { Lock, LockOpen } from "lucide-react";
import type { BookletView } from "./application-contract";

type Gate = BookletView["gates"][number];

/** R06 revision gates in plain words: each stage says whether it is open or
 * locked and what changes the package still includes. The server decides;
 * this only shows its view. */
export function RevisionGates({
  view,
  pagesLocked = null,
}: {
  view: BookletView;
  /** #41: why page changes are closed on this version (an older one). */
  pagesLocked?: string | null;
}) {
  const t = useTranslations("ui");
  const of = (category: Gate["category"]) =>
    view.gates.find((g) => g.category === category);
  const groups = [
    { title: t("m3b1d9676c6bc"), categories: ["story", "style"] as const },
    { title: t("m933995c515a3"), categories: ["reference"] as const },
    { title: t("m4f509f7d8d09"), categories: ["page"] as const },
  ];
  const label: Record<Gate["category"], string> = {
    story: t("me9e509dcd358"),
    style: t("m7e744141b40e"),
    reference: t("m7f635ab40e2d"),
    page: t("m9046da16aea9"),
  };
  if (!view.gates.length) return null;
  return (
    <section aria-labelledby="revision-gates" className="space-y-3">
      <h3 id="revision-gates" className="font-medium">
        {t("m681cce1811d4")}
      </h3>
      <ol className="grid gap-3 sm:grid-cols-3">
        {groups.map((group) => (
          <li key={group.title} className="space-y-2 rounded-xl border p-3">
            <p className="text-caption text-muted-foreground">{group.title}</p>
            <ul className="space-y-2">
              {group.categories.map((category) => {
                const gate = of(category);
                if (!gate) return null;
                const reason = category === "page" ? pagesLocked : null;
                const locked = gate.locked || !!reason;
                return (
                  <li key={category} data-gate={category}>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium">
                      {locked ? (
                        <Lock aria-hidden="true" className="size-4" />
                      ) : (
                        <LockOpen aria-hidden="true" className="size-4" />
                      )}
                      {label[category]}
                      <span className="text-supporting font-normal whitespace-nowrap text-muted-foreground">
                        · {locked ? t("ma424e33d9093") : t("med077f3d8125")}
                      </span>
                    </p>
                    {reason && (
                      <p className="text-supporting text-muted-foreground">
                        {reason}
                      </p>
                    )}
                    {!locked && (
                      <p className="text-supporting text-muted-foreground">
                        {t("mf9cb8cfb4283", { count: gate.included })}
                        {" · "}
                        {gate.extraCredits === null
                          ? t("m31820bd5f492")
                          : t("mdfdbef3fe125", { credits: gate.extraCredits })}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
      {of("story")?.locked && (
        <p className="text-supporting text-muted-foreground">
          {t("m966d5124ef3d")}
        </p>
      )}
    </section>
  );
}
