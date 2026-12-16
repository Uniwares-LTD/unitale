"use client";

import { useEffect, useId, useState } from "react";
import { useFormatter } from "next-intl";
import { api } from "@/lib/client/api";
import {
  newerPublication,
  workflowVersionsSchema,
  type WorkflowVersionSelection,
  type WorkflowVersions,
} from "@/lib/contracts/workflow-versions";
import { Button } from "@/components/ui/button";
import { FieldLabel } from "@/components/ui/field";
import { HelpTip } from "./admin-editors";
import { orchestratorHelp } from "@/lib/admin-labels";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function WorkflowVersionPicker({
  appId,
  currentWorkflowId,
  label,
  disabled,
  onRegister,
  copy = false,
}: {
  appId: string;
  currentWorkflowId?: string;
  label: string;
  disabled: boolean;
  onRegister: (selection?: WorkflowVersionSelection) => void;
  copy?: boolean;
}) {
  const format = useFormatter();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [versions, setVersions] = useState<
    (WorkflowVersions["versions"][number] & { page: number })[]
  >([]);
  const [hasMore, setHasMore] = useState(false);
  const [draft, setDraft] = useState<WorkflowVersions["draft"]>(null);
  const [selected, setSelected] = useState("");
  const [newerId, setNewerId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      try {
        const result = await api(
          "/api/admin/orchestrators/manage",
          workflowVersionsSchema,
          {
            method: "POST",
            body: { action: "versions", appId, page },
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        setVersions((prior) => [
          ...prior.filter(
            (row) => !result.versions.some((item) => item.id === row.id),
          ),
          ...result.versions.map((row) => ({ ...row, page: result.page })),
        ]);
        setHasMore(result.hasMore);
        if (result.draft) setDraft(result.draft);
        // A changed draft wins, so re-registering never silently keeps the
        // old publication (Uniwares-LTD/unitale#21). A newer publication made in
        // Dify comes next. Otherwise keep the current version.
        const newer = copy ? "" : newerPublication(result, currentWorkflowId);
        if (result.page === 1) setNewerId(newer);
        if (!copy && result.draft?.changed.length)
          setSelected((prior) => prior || "draft");
        else if (newer) setSelected((prior) => prior || newer);
        else if (result.versions.some((row) => row.id === currentWorkflowId))
          setSelected((prior) => prior || currentWorkflowId!);
      } catch {
        if (!controller.signal.aborted)
          setError("Versions could not be loaded. Close and reopen to retry.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [open, appId, page, currentWorkflowId, copy]);
  const chosen = versions.find((row) => row.id === selected);
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) {
          setVersions([]);
          setSelected("");
          setDraft(null);
          setNewerId("");
          setPage(1);
          setHasMore(false);
          setError("");
          setLoading(true);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button disabled={disabled}>{label}</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Choose workflow version</DialogTitle>
          <DialogDescription>
            Choose the version for future Runs. Accepted Runs keep their saved
            version.
          </DialogDescription>
        </DialogHeader>
        {currentWorkflowId && (
          <p className="break-all text-sm">
            {"Current registered version: " + currentWorkflowId}
          </p>
        )}
        <div className="flex items-center gap-1">
          <FieldLabel htmlFor={id}>Workflow version</FieldLabel>
          <HelpTip label="Workflow version">
            {orchestratorHelp.workflowVersion}
          </HelpTip>
        </div>
        <Select value={selected} onValueChange={setSelected} disabled={loading}>
          <SelectTrigger id={id} className="w-full min-w-0">
            <SelectValue placeholder="Select a version" />
          </SelectTrigger>
          <SelectContent>
            {!copy && (
              <SelectItem value="draft">
                {draft?.changed.length
                  ? "Saved draft — changed, will be published"
                  : "Saved draft — publish if changed"}
              </SelectItem>
            )}
            {versions.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {row.name ||
                  (row.number == null ? row.version : `#${row.number}`)}{" "}
                ·{" "}
                {format.dateTime(new Date(row.createdAt * 1000), {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}{" "}
                · {row.id.slice(0, 8)}
                {row.id === currentWorkflowId ? ` · ${"Current"}` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!copy && draft && (
          <p role="status" className="text-sm">
            {draft.failed
              ? "Could not compare the saved draft with the published version. Check the draft in Dify before re-registering."
              : !draft.published
                ? "Nothing is published yet. The saved draft will be published."
                : draft.changed.length
                  ? `The saved draft differs from the published version: ${draft.changed.join(", ")}.`
                  : "The saved draft matches the published version."}
          </p>
        )}
        {newerId && !draft?.changed.length && (
          <p role="status" className="text-sm">
            A newer version is published in Dify than the one registered here,
            so it is selected by default.
          </p>
        )}
        {selected === "draft" && (
          <p className="text-sm text-muted-foreground">
            This publishes the saved Dify draft if it has changed, then
            registers it for new Runs.
          </p>
        )}
        {chosen && <p className="break-all text-sm">{chosen.id}</p>}
        {loading && <p role="status">Loading versions…</p>}
        {error && <p role="alert">{error}</p>}
        {error ? (
          <Button
            variant="outline"
            onClick={() => {
              setOpen(false);
            }}
          >
            Close
          </Button>
        ) : (
          hasMore && (
            <Button
              variant="outline"
              disabled={loading}
              onClick={() => setPage((value) => value + 1)}
            >
              Load more versions
            </Button>
          )
        )}
        <DialogFooter>
          <Button
            disabled={disabled || loading || (selected !== "draft" && !chosen)}
            onClick={() => {
              setOpen(false);
              onRegister(
                chosen
                  ? { workflowId: chosen.id, page: chosen.page }
                  : undefined,
              );
            }}
          >
            {copy
              ? "Create a copy for this environment"
              : "Register selected version"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
