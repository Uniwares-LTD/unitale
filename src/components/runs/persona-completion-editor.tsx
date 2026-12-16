"use client";
import { useId, useRef, useState } from "react";

import { Notice, SubmitButton } from "@/components/page-patterns";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import {
  defaultCompletionInstructions,
  type PersonaCompletionSettings,
} from "@/lib/contracts/personas";
import type { personaCompletionView } from "@/lib/server/runs/persona-completion-settings";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { useLeaveGuard } from "@/components/leave-guard";
import type { SaveResult } from "@/lib/design-helpers";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { HelpTip } from "./admin-editors";
import { personaHelp } from "@/lib/admin-labels";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type View = Awaited<ReturnType<typeof personaCompletionView>>;
export function CompletionEditor({
  initial,
  onReady,
}: {
  initial: View;
  onReady: (ready: boolean) => void;
}) {
  const prefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [settings, setSettings] = useState<PersonaCompletionSettings>(
    initial.settings,
  );
  const [baseline, setBaseline] = useState(initial.settings);
  const [revision, setRevision] = useState(initial.revision);
  const [ready, setReady] = useState(initial.ready);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  async function save(): Promise<SaveResult> {
    if (busy || !formRef.current?.checkValidity()) return "failed";
    setBusy(true);
    setMessage("");
    try {
      const next = await api(
        "/api/admin/personas/completion",
        z.object({ revision: z.number() }),
        { method: "POST", body: { revision, settings, reason } },
      );
      setRevision(next.revision);
      const available =
        initial.connectionReady && settings.enabled && !!settings.model;
      setReady(available);
      onReady(available);
      setBaseline(settings);
      setReason("");
      setMessage("Saved.");
      return "saved";
    } catch (error) {
      setMessage(
        error instanceof ApiError
          ? error.message
          : "Could not confirm the save. Reload before retrying.",
      );
      return error instanceof ApiError && error.code !== "INVALID_RESPONSE"
        ? "failed"
        : "unknown";
    } finally {
      setBusy(false);
    }
  }
  useLeaveGuard({
    dirty:
      JSON.stringify(settings) !== JSON.stringify(baseline) || Boolean(reason),
    save,
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Persona completion</CardTitle>
          <Badge variant={ready ? "default" : "secondary"}>
            {ready ? "Ready" : "Not ready"}
          </Badge>
          {initial.connectionReady && (
            <Badge variant="outline">Connection configured</Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          The model and shared instructions for every persona.
        </p>
      </CardHeader>
      <CardContent>
        {!initial.connectionReady && (
          <div className="mb-4 flex items-center gap-1">
            <p className="text-sm text-muted-foreground">
              Needs the completion variables on the server.
            </p>
            <HelpTip label="completion variables">
              {personaHelp.connection}
            </HelpTip>
          </div>
        )}
        <form
          ref={formRef}
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={busy} className="space-y-4">
            <div className="flex items-center gap-2">
              <Checkbox
                id={`${prefix}-enabled`}
                checked={settings.enabled}
                onCheckedChange={(v) =>
                  setSettings({ ...settings, enabled: v === true })
                }
              />
              <FieldLabel htmlFor={`${prefix}-enabled`}>Enabled</FieldLabel>
              <HelpTip label="Enabled">{personaHelp.completionEnabled}</HelpTip>
            </div>
            <Field className="space-y-2">
              <div className="flex items-center gap-1">
                <FieldLabel htmlFor={`${prefix}-model`}>Model ID</FieldLabel>
                <HelpTip label="Model ID">{personaHelp.model}</HelpTip>
              </div>
              <Input
                id={`${prefix}-model`}
                value={settings.model}
                required={settings.enabled}
                maxLength={200}
                onChange={(e) =>
                  setSettings({ ...settings, model: e.target.value })
                }
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field className="space-y-2">
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor={`${prefix}-temperature`}>
                    Temperature (optional)
                  </FieldLabel>
                  <HelpTip label="Temperature">
                    {personaHelp.temperature}
                  </HelpTip>
                </div>
                <Input
                  id={`${prefix}-temperature`}
                  type="number"
                  min={0}
                  max={2}
                  step="0.1"
                  value={settings.temperature ?? ""}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      temperature:
                        e.target.value === "" ? null : Number(e.target.value),
                    })
                  }
                />
              </Field>
              <Field className="space-y-2">
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor={`${prefix}-tokens`}>
                    Maximum output tokens
                  </FieldLabel>
                  <HelpTip label="Maximum output tokens">
                    {personaHelp.maxOutputTokens}
                  </HelpTip>
                </div>
                <Input
                  id={`${prefix}-tokens`}
                  required
                  type="number"
                  min={1}
                  max={32768}
                  value={settings.maxOutputTokens}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      maxOutputTokens: Number(e.target.value),
                    })
                  }
                />
              </Field>
            </div>
            <Field className="space-y-2">
              <div className="flex items-center gap-1">
                <FieldLabel htmlFor={`${prefix}-parameter`}>
                  Token limit parameter
                </FieldLabel>
                <HelpTip label="Token limit parameter">
                  {personaHelp.tokenParameter}
                </HelpTip>
              </div>
              <Select
                value={settings.tokenParameter}
                onValueChange={(v) =>
                  setSettings({
                    ...settings,
                    tokenParameter:
                      v as PersonaCompletionSettings["tokenParameter"],
                  })
                }
              >
                <SelectTrigger id={`${prefix}-parameter`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="max_completion_tokens">
                    max_completion_tokens
                  </SelectItem>
                  <SelectItem value="max_tokens">max_tokens</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field className="space-y-2">
              <div className="flex items-center gap-1">
                <FieldLabel htmlFor={`${prefix}-instructions`}>
                  Shared instructions
                </FieldLabel>
                <HelpTip label="Shared instructions">
                  {personaHelp.sharedInstructions}
                </HelpTip>
              </div>
              <Textarea
                id={`${prefix}-instructions`}
                required
                maxLength={8000}
                rows={5}
                value={settings.instructions}
                onChange={(e) =>
                  setSettings({ ...settings, instructions: e.target.value })
                }
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit!"
                onClick={() =>
                  setSettings({
                    ...settings,
                    instructions: defaultCompletionInstructions,
                  })
                }
              >
                Reset to default
              </Button>
            </Field>
            <p className="text-sm text-muted-foreground">
              Applies to future Runs.
            </p>
            <Field className="space-y-2">
              <div className="flex items-center gap-1">
                <FieldLabel htmlFor={`${prefix}-reason`}>
                  Change reason (optional)
                </FieldLabel>
                <HelpTip label="Change reason">{personaHelp.reason}</HelpTip>
              </div>
              <Input
                id={`${prefix}-reason`}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <SubmitButton pending={busy}>
              {busy ? "Saving…" : "Save completion settings"}
            </SubmitButton>
          </fieldset>
          {message && <Notice title={message} />}
        </form>
      </CardContent>
    </Card>
  );
}
