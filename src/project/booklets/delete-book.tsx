"use client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2, Undo2 } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { toast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  bookletDeletionResultSchema,
  type deleteBlock,
} from "./application-contract";

const send = (id: string, action: "delete" | "restore") =>
  api(`/api/booklets/${encodeURIComponent(id)}`, bookletDeletionResultSchema, {
    method: "POST",
    body: { action },
  });

/** #325: deletes a whole book after a clear confirmation. The server decides again. */
export function DeleteBook({
  id,
  title,
  blocked,
}: {
  id: string;
  title: string;
  /** Known to be refused now: the dialog says what to do and offers no delete. */
  blocked: ReturnType<typeof deleteBlock>;
}) {
  const t = useTranslations("ui");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<"busy" | "failed" | null>(null);
  const deleted = useRef(false);
  const busy = blocked ?? (problem === "busy" ? "working" : null);

  async function remove() {
    setPending(true);
    setProblem(null);
    try {
      await send(id, "delete");
      deleted.current = true;
      setOpen(false);
      toast.confirm(t("m501754bfa8da"));
      router.refresh();
    } catch (error) {
      const refused =
        error instanceof ApiError && error.code === "BOOKLET_CONFLICT";
      setProblem(refused ? "busy" : "failed");
      // The card was older than the book: its new status tells a question from work.
      if (refused) router.refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setProblem(null);
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ms-auto size-11 shrink-0 text-muted-foreground"
        >
          <Trash2 aria-hidden="true" />
          <span className="sr-only">
            {t("me2d0a54968ea")}: <bdi>{title}</bdi>
          </span>
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          // The deleted card takes its button with it: keep the keyboard on the page.
          if (!deleted.current) return;
          event.preventDefault();
          document.getElementById("library-title")?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t("m1a735fdd2bb2")}</AlertDialogTitle>
          <AlertDialogDescription>
            {/* The title keeps its own direction inside either language. */}
            <bdi className="block font-medium text-foreground [overflow-wrap:anywhere]">
              {title}
            </bdi>
            <span className="mt-2 block">
              {busy === "question"
                ? t("m91b3ebe483f4")
                : busy
                  ? t("mdf9576d6f4bd")
                  : t("me11ed03255a7")}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem === "failed" && (
          <Notice tone="error" title={t("m02607662160a")} />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {busy ? t("m7d9eb7acb13e") : t("m19766ed6ccb2")}
          </AlertDialogCancel>
          {!busy && (
            <SubmitButton
              variant="destructive"
              pending={pending}
              onClick={() => void remove()}
            >
              {t("m1baf99db727d")}
            </SubmitButton>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Brings one deleted book back into the library. */
export function RestoreBook({ id, title }: { id: string; title: string }) {
  const t = useTranslations("ui");
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function restore() {
    setPending(true);
    try {
      await send(id, "restore");
      document.getElementById("library-title")?.focus();
      toast.confirm(t("m205de9d33c67"));
      router.refresh();
    } catch (error) {
      // The recovery time ended while this page was open: the refresh removes the entry.
      const ended =
        error instanceof ApiError && error.code === "BOOKLET_NOT_FOUND";
      toast.error(ended ? t("m5e0b7c42d918") : t("m3c93196b1cd5"));
      if (ended) router.refresh();
      setPending(false);
    }
  }

  return (
    <SubmitButton
      variant="outline"
      className="min-h-11 rounded-full"
      pending={pending}
      onClick={() => void restore()}
    >
      {!pending && <Undo2 aria-hidden="true" />}
      {t("m8295d4fa3d26")}
      <span className="sr-only">
        : <bdi>{title}</bdi>
      </span>
    </SubmitButton>
  );
}
