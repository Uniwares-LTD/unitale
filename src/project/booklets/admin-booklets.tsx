"use client";

// Administration copy is English/LTR by design (no locale catalogs).
import { useState } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { api, ApiError } from "@/lib/client/api";
import type { bookletAdminView } from "@/lib/server/booklets/admin";
import type { SaveResult } from "@/lib/design-helpers";
import { useLeaveGuard } from "@/components/leave-guard";
import { Notice, SubmitButton, EmptyState } from "@/components/page-patterns";
import { StatusBadge } from "@/components/status-badge";
import { toast } from "@/components/toast";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { AiModesCard } from "./ai-modes-card";
import { ManagerModelCard } from "./manager-model-card";
import { bookletIdSchema } from "./contracts";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type View = Awaited<ReturnType<typeof bookletAdminView>>;
type Policy = View["policies"][number];
type Defaults = NonNullable<Policy["retryDefaults"]>;
const fields: { key: keyof Defaults; label: string; help: string }[] = [
  {
    key: "paidLlm",
    label: "Paid LLM actions",
    help: "Extra automatic attempts after a retriable paid text failure or a step stopped for taking too long.",
  },
  {
    key: "paidImage",
    label: "Paid image actions",
    help: "Extra attempts after a paid picture fails or is stopped for taking too long. 0 means no retry. Applies to new booklets.",
  },
  {
    key: "nonPaid",
    label: "Retriable non-paid actions",
    help: "Extra automatic attempts for retriable unpaid steps.",
  },
];
const saved = z.object({
  policyId: z.string(),
  retryDefaults: z.object({
    paidLlm: z.number(),
    paidImage: z.number(),
    nonPaid: z.number(),
  }),
  retryDefaultsVersion: z.string(),
});

const savedDefault = z.object({ catalogId: z.string(), version: z.string() });
const savedChecks = z.object({
  policyId: z.string(),
  imageChecks: z.union([z.literal(1), z.literal(2)]),
  imageChecksVersion: z.string(),
});
const checksHelp: Record<1 | 2, string> = {
  1: "One check reviews each generated picture.",
  2: "Two checks review each picture and its exact request in parallel. A failed request check discards the picture; after two discards a book uses one check.",
};

function ImageChecksForm({ policy }: { policy: Policy }) {
  const [saved, setSaved] = useState({
    value: policy.imageChecks,
    version: policy.imageChecksVersion,
    state: policy.imageChecksState,
  });
  const [value, setValue] = useState<1 | 2>(policy.imageChecks ?? 1);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const id = `${policy.id}-image-checks`;
  const dirty = value !== saved.value;
  // A missing or invalid stored value can be saved as shown.
  const canSave = dirty || saved.state !== "valid";

  async function save(): Promise<SaveResult> {
    if (pending) return "unknown";
    setPending(true);
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets", savedChecks, {
        method: "PATCH",
        body: {
          policyId: policy.id,
          expectedVersion: saved.version,
          next: value,
        },
      });
      setSaved({
        value: result.imageChecks,
        version: result.imageChecksVersion,
        state: "valid",
      });
      setValue(result.imageChecks);
      toast.confirm("Image checks saved for new productions.");
      return "saved";
    } catch (error) {
      setNotice(
        error instanceof ApiError
          ? error.message
          : "The setting couldn’t be saved. Reload and check it.",
      );
      return error instanceof ApiError ? "failed" : "unknown";
    } finally {
      setPending(false);
    }
  }

  useLeaveGuard({ dirty, save });

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void save();
      }}
    >
      {notice && (
        <Notice tone="error" title="Not saved">
          {notice}
        </Notice>
      )}
      <FieldSet className="gap-3">
        <FieldLegend className="text-sm font-medium">Image checks</FieldLegend>
        <RadioGroup
          aria-label="Image checks"
          aria-describedby={`${id}-help`}
          value={String(value)}
          disabled={pending}
          onValueChange={(next) => setValue(next === "2" ? 2 : 1)}
          className="grid gap-3 sm:grid-cols-2"
        >
          {([1, 2] as const).map((option) => (
            <FieldLabel
              key={option}
              htmlFor={`${id}-${option}`}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border bg-card p-3 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[[data-state=checked]]:border-primary"
            >
              <RadioGroupItem id={`${id}-${option}`} value={String(option)} />
              {option === 1 ? "One check" : "Two checks"}
            </FieldLabel>
          ))}
        </RadioGroup>
        <FieldDescription id={`${id}-help`}>
          {saved.state === "invalid"
            ? "The saved value is invalid: new productions cannot start until you save one. "
            : saved.state === "missing"
              ? "None saved: new productions use one check. "
              : ""}
          {checksHelp[value]} Books already started keep their setting.
        </FieldDescription>
      </FieldSet>
      <SubmitButton pending={pending} disabled={!canSave}>
        Save image checks
      </SubmitButton>
    </form>
  );
}

function DefaultPackageCard({ initial }: { initial: View["defaultPackage"] }) {
  const [current, setCurrent] = useState(initial);
  const [catalogId, setCatalogId] = useState(initial.catalogId ?? "");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const dirty = catalogId.trim() !== (current.catalogId ?? "");
  const fieldId = "default-booklet-catalog";

  async function save(): Promise<SaveResult> {
    if (pending) return "unknown";
    const selected = bookletIdSchema.safeParse(catalogId.trim());
    if (!selected.success) {
      setError("Enter a published booklet catalog ID.");
      document.getElementById(fieldId)?.focus();
      return "failed";
    }
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets", savedDefault, {
        method: "PUT",
        body: { catalogId: selected.data, expectedVersion: current.version },
      });
      setCurrent({ ...result, available: true });
      setCatalogId(result.catalogId);
      toast.confirm("Default booklet package saved.");
      return "saved";
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "BOOKLET_UNAVAILABLE") {
        setError(
          "Choose a published booklet package with a matching, usable workflow policy.",
        );
        return "failed";
      }
      if (cause instanceof ApiError && cause.code === "CONFLICT") {
        setNotice(
          "The default package changed. Reload this page before saving again.",
        );
        return "failed";
      }
      if (
        cause instanceof ApiError &&
        [
          "FORBIDDEN",
          "UNAUTHENTICATED",
          "ACCOUNT_CHANGED",
          "INVALID_INPUT",
        ].includes(cause.code)
      ) {
        setNotice(
          "The package couldn’t be saved. Check your session and the catalog ID.",
        );
        return "failed";
      }
      setNotice(
        "The save couldn’t be confirmed. Reload this page to check the current package.",
      );
      return "unknown";
    } finally {
      setPending(false);
    }
  }

  useLeaveGuard({ dirty, save });

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Default booklet package
        </CardTitle>
        <CardDescription>
          New conversations quote this package before the customer starts.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {(!current.catalogId || !current.available) && (
          <Notice
            tone="warning"
            title={
              current.catalogId
                ? "Current package unavailable"
                : "No default package"
            }
          >
            Select a published booklet package with a usable workflow policy to
            enable new conversations.
          </Notice>
        )}
        {notice && <Notice tone="error" title={notice} />}
        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (dirty)
              void save().then((outcome) => {
                if (outcome === "failed")
                  document.getElementById(fieldId)?.focus();
              });
          }}
        >
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor={fieldId}>Published catalog ID</FieldLabel>
            <Input
              id={fieldId}
              dir="ltr"
              value={catalogId}
              readOnly={pending}
              maxLength={128}
              aria-invalid={Boolean(error)}
              aria-describedby={
                fieldId + "-help" + (error ? " " + fieldId + "-error" : "")
              }
              onChange={(event) => {
                setCatalogId(event.target.value);
                setError(null);
              }}
            />
            <FieldDescription id={fieldId + "-help"}>
              Enter the full consumption catalog ID listed in Commerce.
            </FieldDescription>
            <FieldError id={fieldId + "-error"}>{error}</FieldError>
          </Field>
          <SubmitButton pending={pending} disabled={!dirty}>
            Save default package
          </SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}

function PolicyCard({ policy }: { policy: Policy }) {
  const [expected, setExpected] = useState(policy.retryDefaults);
  const [version, setVersion] = useState(policy.retryDefaultsVersion);
  const [state, setState] = useState(policy.retryDefaultsState);
  const shown = (defaults: Defaults | null) => ({
    paidLlm: String(defaults?.paidLlm ?? 2),
    paidImage: String(defaults?.paidImage ?? 0),
    nonPaid: String(defaults?.nonPaid ?? 3),
  });
  // The values on screen when the page opened or last saved; edits are compared with these.
  const [baseline, setBaseline] = useState(() => shown(policy.retryDefaults));
  const [values, setValues] = useState(baseline);
  const [errors, setErrors] = useState<Partial<Record<keyof Defaults, string>>>(
    {},
  );
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const id = (key: string) => `${policy.id}-${key}`;
  const changed = fields.some(
    ({ key }) => values[key].trim() !== baseline[key],
  );
  // Missing or invalid stored defaults can be saved as shown, to repair them.
  const canSave = changed || state !== "valid";

  async function save(): Promise<SaveResult> {
    if (pending) return "unknown";
    const found: Partial<Record<keyof Defaults, string>> = {};
    const next = {} as Defaults;
    for (const { key } of fields) {
      const value = Number(values[key]);
      if (!/^\d+$/.test(values[key].trim()) || value > 10)
        found[key] = "Enter a whole number from 0 to 10.";
      else next[key] = value;
    }
    setErrors(found);
    const first = fields.find(({ key }) => found[key]);
    if (first) {
      document.getElementById(id(first.key))?.focus();
      return "failed";
    }
    setPending(true);
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets", saved, {
        method: "POST",
        body: { policyId: policy.id, expectedVersion: version, next },
      });
      setExpected(result.retryDefaults);
      setVersion(result.retryDefaultsVersion);
      setState("valid");
      setBaseline(shown(result.retryDefaults));
      setValues(shown(result.retryDefaults));
      toast.confirm("Retry defaults saved for new productions.");
      return "saved";
    } catch (error) {
      setNotice(
        error instanceof ApiError
          ? error.message
          : "The settings couldn’t be saved. Reload and check them.",
      );
      return error instanceof ApiError ? "failed" : "unknown";
    } finally {
      setPending(false);
    }
  }

  useLeaveGuard({ dirty: changed, save });

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          <span dir="ltr">{policy.profileId}</span> · revision{" "}
          {policy.profileRevision}
        </CardTitle>
        <CardDescription>
          Orchestrator <span dir="ltr">{policy.orchestratorId}</span>{" "}
          configuration {policy.configurationRevision}
          {" · "}
          <StatusBadge tone={policy.current ? "success" : "neutral"}>
            {policy.current
              ? "Uses the orchestrator’s current configuration"
              : "Uses an earlier orchestrator configuration"}
          </StatusBadge>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-2 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">
              Capacity (fixed for this profile revision)
            </dt>
            <dd>
              {policy.capacity
                ? `${policy.capacity.maxStoryPages} pages · ${policy.capacity.maxCharacters} characters · ${policy.capacity.maxLocations} locations · ${policy.capacity.languages.join(", ")}`
                : "Missing or invalid: new productions cannot start"}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Reviewer policy</dt>
            <dd>
              {policy.reviewer
                ? `${policy.reviewer.id} · revision ${policy.reviewer.revision}`
                : "Not configured"}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Saved retry defaults</dt>
            <dd>
              {state === "valid" && expected ? (
                <ul>
                  {fields.map(({ key, label }) => (
                    <li key={key}>
                      {label}: {expected[key]}
                    </li>
                  ))}
                </ul>
              ) : state === "invalid" ? (
                "Invalid: save valid values to repair. New productions cannot start until then."
              ) : (
                "Not set: new productions cannot start"
              )}
            </dd>
          </div>
        </dl>
        {notice && (
          <Notice tone="error" title="Not saved">
            {notice}
          </Notice>
        )}
        <form
          noValidate
          className="grid gap-4 sm:grid-cols-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save();
          }}
        >
          {fields.map(({ key, label, help }) => (
            <Field key={key} data-invalid={Boolean(errors[key])}>
              <FieldLabel htmlFor={id(key)}>{label}</FieldLabel>
              <Input
                id={id(key)}
                inputMode="numeric"
                value={values[key]}
                readOnly={pending}
                aria-invalid={Boolean(errors[key])}
                aria-describedby={`${id(key)}-help${errors[key] ? ` ${id(key)}-error` : ""}`}
                onChange={(event) => {
                  setValues((old) => ({ ...old, [key]: event.target.value }));
                  setErrors((old) => ({ ...old, [key]: undefined }));
                }}
              />
              <p
                id={`${id(key)}-help`}
                className="text-sm text-muted-foreground"
              >
                {help}
              </p>
              <FieldError id={`${id(key)}-error`}>{errors[key]}</FieldError>
            </Field>
          ))}
          <div className="sm:col-span-3">
            <SubmitButton pending={pending} disabled={!canSave}>
              Save retry defaults
            </SubmitButton>
          </div>
        </form>
        <ImageChecksForm policy={policy} />
      </CardContent>
    </Card>
  );
}

const provisioned = z.object({
  applied: z.boolean(),
  orchestratorId: z.string(),
  revision: z.number(),
  suiteFingerprint: z.string(),
  configurationRevision: z.number(),
  bindsAdapter: z.boolean(),
  profile: z.object({ id: z.string(), revision: z.number() }),
  managerWorkflowId: z.string(),
  children: z.record(
    z.string(),
    z.object({
      appId: z.string(),
      workflowId: z.string(),
      toolName: z.string(),
    }),
  ),
  providerPackages: z.array(z.string()),
  reviewer: z.object({
    id: z.string(),
    revision: z.number(),
    publicationId: z.string(),
  }),
});
type Provisioned = z.infer<typeof provisioned>;
const settingsExample = `{
  "capacity": { "id": "…", "revision": 1, "maxStoryPages": 8, "coverSupported": true, "maxCharacters": 4, "maxLocations": 4, "maxPanelsPerPage": 4, "maxStyleSamples": 2, "canvases": [{ "width": 1024, "height": 1024, "mime": "image/png" }], "languages": [{ "tag": "en", "direction": "ltr" }] },
  "retryDefaults": { "paidLlm": 1, "paidImage": 0, "nonPaid": 2 },
  "imageChecks": 1,
  "reviewer": { "id": "…", "revision": 1 }
}`;
// Known refusals. Anything else after Provision may have committed.
const knownCodes = [
  "BOOKLET_PROVISIONING",
  "FORBIDDEN",
  "UNAUTHENTICATED",
  "ACCOUNT_CHANGED",
  "INVALID_INPUT",
  "DIFY_TOOL_CREDENTIAL_MISMATCH",
  "DIFY_TOOL_CREDENTIAL_REQUIRED",
  "DIFY_ENVIRONMENT_OWNERSHIP",
];
type ProvisionErrors = { orchestrator?: string; settings?: string };

function ProvisionCard() {
  const router = useRouter();
  const [orchestratorId, setOrchestratorId] = useState("");
  const [settings, setSettings] = useState("");
  const [errors, setErrors] = useState<ProvisionErrors>({});
  const [notice, setNotice] = useState<{
    title: string;
    body: string;
    unknown: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<{
    key: string;
    result: Provisioned;
  } | null>(null);
  const [pending, setPending] = useState<"preview" | "apply" | null>(null);
  const id = (key: string) => `provision-${key}`;

  const found: ProvisionErrors = {};
  if (!orchestratorId.trim())
    found.orchestrator = "Enter the registered Manager’s orchestrator ID.";
  let value: unknown = null;
  try {
    value = JSON.parse(settings);
  } catch {
    value = null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    found.settings =
      "Enter a JSON object with capacity, retryDefaults and reviewer.";
  const body = {
    orchestratorId: orchestratorId.trim(),
    ...((value ?? {}) as Record<string, unknown>),
  };
  const key = Object.keys(found).length ? "" : JSON.stringify(body);
  const shown = preview && preview.key === key ? preview.result : null;

  async function run(apply: boolean) {
    if (pending) return;
    if (!key) {
      setErrors(found);
      document
        .getElementById(id(found.orchestrator ? "orchestrator" : "settings"))
        ?.focus();
      return;
    }
    if (apply && !shown) return;
    setPending(apply ? "apply" : "preview");
    setErrors({});
    setNotice(null);
    try {
      const result = await api("/api/admin/booklets/provision", provisioned, {
        method: "POST",
        timeoutMs: 120000,
        body:
          apply && shown
            ? {
                ...body,
                expectedRevision: shown.revision,
                expectedSuite: shown.suiteFingerprint,
                apply: true,
              }
            : { ...body, apply: false },
      });
      if (apply) {
        setPreview(null);
        toast.confirm("Workflow policy provisioned.");
        router.refresh();
      } else setPreview({ key, result });
    } catch (cause) {
      setPreview(null);
      // A preview writes nothing, so every server refusal is shown as given.
      const known =
        cause instanceof ApiError &&
        (knownCodes.includes(cause.code) ||
          (!apply &&
            ![
              "SERVICE_UNAVAILABLE",
              "INVALID_RESPONSE",
              "REQUEST_FAILED",
            ].includes(cause.code)));
      setNotice(
        known
          ? {
              title: apply ? "Not provisioned" : "Preview didn’t pass",
              body: (cause as ApiError).message,
              unknown: false,
            }
          : apply
            ? {
                title: "Outcome unknown",
                body: "Provisioning couldn’t be confirmed. Reload this page and check the policies before trying again.",
                unknown: true,
              }
            : {
                title: "Preview couldn’t complete",
                body: "Dify or the server didn’t respond in time. Try the preview again.",
                unknown: false,
              },
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Provision workflow policy
        </CardTitle>
        <CardDescription>
          Reads the registered Manager and its six specialist publications back
          from Dify, checks them and binds them to an execution profile. Preview
          first; provisioning writes once and can’t be edited. Disable any
          earlier Manager for the same profile first.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {notice && (
          <Notice
            tone={notice.unknown ? "warning" : "error"}
            title={notice.title}
          >
            {notice.body}
          </Notice>
        )}
        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void run(false);
          }}
        >
          <Field data-invalid={Boolean(errors.orchestrator)}>
            <FieldLabel htmlFor={id("orchestrator")}>
              Orchestrator ID
            </FieldLabel>
            <Input
              id={id("orchestrator")}
              dir="ltr"
              value={orchestratorId}
              readOnly={Boolean(pending)}
              maxLength={128}
              aria-invalid={Boolean(errors.orchestrator)}
              aria-describedby={`${id("orchestrator")}-help${errors.orchestrator ? ` ${id("orchestrator")}-error` : ""}`}
              onChange={(event) => {
                setOrchestratorId(event.target.value);
                setErrors((old) => ({ ...old, orchestrator: undefined }));
                // An unknown outcome stays until a reload or a new preview.
                setNotice((old) => (old?.unknown ? old : null));
              }}
            />
            <FieldDescription id={`${id("orchestrator")}-help`}>
              The registered Manager: dify- followed by its Dify app ID.
            </FieldDescription>
            <FieldError id={`${id("orchestrator")}-error`}>
              {errors.orchestrator}
            </FieldError>
          </Field>
          <Field data-invalid={Boolean(errors.settings)}>
            <FieldLabel htmlFor={id("settings")}>
              Capacity, retry defaults and reviewer policy (JSON)
            </FieldLabel>
            <Textarea
              id={id("settings")}
              dir="ltr"
              className="min-h-48 font-mono text-xs"
              value={settings}
              placeholder={settingsExample}
              readOnly={Boolean(pending)}
              aria-invalid={Boolean(errors.settings)}
              aria-describedby={`${id("settings")}-help${errors.settings ? ` ${id("settings")}-error` : ""}`}
              onChange={(event) => {
                setSettings(event.target.value);
                setErrors((old) => ({ ...old, settings: undefined }));
                // An unknown outcome stays until a reload or a new preview.
                setNotice((old) => (old?.unknown ? old : null));
              }}
            />
            <FieldDescription id={`${id("settings")}-help`}>
              Capacity is fixed for its profile revision. The reviewer
              publication and everything else come from Dify.
            </FieldDescription>
            <FieldError id={`${id("settings")}-error`}>
              {errors.settings}
            </FieldError>
          </Field>
          <div className="flex flex-wrap gap-3">
            <SubmitButton
              pending={pending === "preview"}
              disabled={pending === "apply"}
              variant="outline"
            >
              Preview
            </SubmitButton>
            <Button
              type="button"
              disabled={!shown || Boolean(pending)}
              aria-busy={pending === "apply" || undefined}
              onClick={() => void run(true)}
            >
              Provision
            </Button>
          </div>
        </form>
        {shown && (
          <Notice tone="info" title="Preview passed">
            <dl className="grid gap-2 text-sm">
              <div>
                <dt className="text-muted-foreground">Orchestrator</dt>
                <dd>
                  Revision {shown.revision}, configuration{" "}
                  {shown.configurationRevision}
                  {shown.bindsAdapter ? " (binds the booklet adapter)" : ""}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Profile</dt>
                <dd>
                  <span dir="ltr">{shown.profile.id}</span> · revision{" "}
                  {shown.profile.revision}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Manager publication</dt>
                <dd dir="ltr" className="font-mono text-xs">
                  {shown.managerWorkflowId}
                </dd>
              </div>
              {Object.entries(shown.children).map(([role, child]) => (
                <div key={role}>
                  <dt className="text-muted-foreground">{role}</dt>
                  <dd dir="ltr" className="font-mono text-xs">
                    {child.toolName} · {child.workflowId}
                  </dd>
                </div>
              ))}
              <div>
                <dt className="text-muted-foreground">Plugin packages</dt>
                <dd dir="ltr" className="font-mono text-xs">
                  {shown.providerPackages.join(" · ")}
                </dd>
              </div>
            </dl>
          </Notice>
        )}
      </CardContent>
    </Card>
  );
}

export function AdminBooklets({ initial }: { initial: View }) {
  return (
    <div className="page-stack">
      <AiModesCard initial={initial.aiModes} simulated={initial.simulated} />
      <ManagerModelCard initial={initial.managerModel} />
      <DefaultPackageCard initial={initial.defaultPackage} />
      <ProvisionCard />
      {initial.policies.length === 0 ? (
        <EmptyState
          title="No booklet bindings"
          description="Provision a workflow policy above. Booklets cannot start until one exists with capacity and retry defaults."
        />
      ) : (
        initial.policies.map((policy) => (
          <PolicyCard key={policy.id} policy={policy} />
        ))
      )}
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Recent retry authorizations
          </CardTitle>
          <CardDescription>
            Customer-authorized extra attempts after automatic retries ran out.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {initial.retryEvidence.length === 0 ? (
            <p className="text-sm text-muted-foreground">None recorded.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time (UTC)</TableHead>
                  <TableHead>Production</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead>Attempt</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {initial.retryEvidence.map((row, index) => (
                  <TableRow key={index}>
                    <TableCell>
                      {row.at?.replace("T", " ").slice(0, 16) ?? "—"}
                    </TableCell>
                    <TableCell dir="ltr" className="font-mono text-xs">
                      {row.productionId.slice(0, 16)}
                    </TableCell>
                    <TableCell>{row.category}</TableCell>
                    <TableCell>{row.retryOrdinal}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
