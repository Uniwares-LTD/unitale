"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Notice } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/client/api";
import { toast } from "@/components/toast";
import { bookletViewSchema, type BookletView } from "../application-contract";
import { BookletActions } from "../booklet-actions";
import { BookletHistoryPanel } from "../booklet-history";
import { RevisionGates } from "../revision-gates";
import { TestBadge } from "../test-badge";
import { NewVersionForm } from "../new-version";
import { Info } from "lucide-react";
import { useDialogHistory } from "@/project/components/conversation/use-dialog-history";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function BookDetails({
  productionId,
  runId,
  refreshKey,
  refreshConversation,
  open,
  onOpenChange,
  focus = null,
}: {
  productionId: string;
  runId: string | null;
  refreshKey: string;
  refreshConversation: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The library's "Start a new version" link scrolls to that section. */
  focus?: "version" | null;
}) {
  const t = useTranslations("ui");
  // Back closes Book details instead of leaving the book (#41 U2).
  useDialogHistory(open, () => onOpenChange(false));
  const [view, setView] = useState<BookletView | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      api(
        `/api/booklets/${encodeURIComponent(productionId)}`,
        bookletViewSchema,
      ),
    [productionId],
  );
  useEffect(() => {
    if (!open) return;
    let live = true;
    load().then(
      (value) => {
        if (live) {
          setView(value);
          setFailed(false);
        }
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [load, open, refreshKey]);
  const ready = !!view;
  useEffect(() => {
    if (open && ready && focus === "version")
      document
        .getElementById("new-version")
        ?.scrollIntoView({ block: "start" });
  }, [open, ready, focus]);

  const kinds: Record<string, string> = {
    concept: t("m54287be80625"),
    outline: t("meabbf3abaf8d"),
    manuscript: t("md16bb3df6fcd"),
    description: t("m526e0087cc3f"),
    roster: t("m710a6e8b03d3"),
    style: t("m7e744141b40e"),
    reference: t("m1a11982bb733"),
    "page-plan": t("m3d92cbd77e0d"),
    "page-spec": t("m3d92cbd77e0d"),
    "image-spec": t("ma15000000003"),
    "book-layout": t("ma15000000002"),
    "page-image": t("md99d69879e52"),
    "book-manifest": t("md4425bec974a"),
  };
  function refresh() {
    load().then(
      (value) => {
        setView(value);
        setFailed(false);
      },
      () => setFailed(true),
    );
    refreshConversation();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 text-muted-foreground"
        >
          <Info aria-hidden="true" />
          {t("m9f17d3680bca")}
        </Button>
      </DialogTrigger>
      <DialogContent
        data-unitale-book-details
        aria-describedby={undefined}
        className="max-h-[90svh] overflow-y-auto bg-card shadow-none ring-0 sm:max-w-3xl"
      >
        <DialogTitle className="min-h-11 pe-12 font-heading text-section-title">
          {t("m9f17d3680bca")}
        </DialogTitle>
        <div className="space-y-4">
          {failed && (
            <Notice tone="error" title={t("m1ba40346f6b3")}>
              <Button
                type="button"
                variant="outline"
                className="mt-2"
                onClick={refresh}
              >
                {t("md8b8392e2c54")}
              </Button>
            </Notice>
          )}
          {!view && !failed && (
            <Skeleton aria-label={t("mba3bbbe10d8b")} className="h-12 w-full" />
          )}
          {view && (
            <>
              {view.simulated && <TestBadge book />}
              {/* Counts final page pictures, not approvals; zero says nothing. */}
              {!view.completed && view.pages.accepted > 0 && (
                <p className="text-supporting text-muted-foreground">
                  {t("m82f68bf17e33", {
                    accepted: view.pages.accepted,
                    total: view.pages.total,
                  })}
                </p>
              )}
              {/* #41: closed changes stay visible, disabled, with the reason. */}
              <RevisionGates
                view={view}
                pagesLocked={
                  view.locks.pages === "busy"
                    ? t("mba170f4811a0")
                    : view.locks.pages
                      ? t("m4023863988ff")
                      : null
                }
              />
              <BookletActions
                view={view}
                refresh={refresh}
                onStarted={() => {
                  // Back to the conversation, where the new work shows.
                  onOpenChange(false);
                  toast.confirm(t("m32fdaaa65269"));
                }}
              />
              {(view.newVersion || (view.completed && view.locks.version)) && (
                <NewVersionForm
                  productionId={view.productionId}
                  closed={view.locks.version === "newer-version"}
                  locked={
                    view.locks.version === "newer-version"
                      ? t("m4023863988ff")
                      : view.locks.version === "busy"
                        ? t("mba170f4811a0")
                        : null
                  }
                />
              )}
              <BookletHistoryPanel
                view={view}
                currentRunId={runId}
                kindLabel={(kind) => kinds[kind] ?? kind}
              />
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
