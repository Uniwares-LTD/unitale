"use client";

// Administration copy is English/LTR by design (no locale catalogs).
import { useEffect, useRef, useState, type RefObject } from "react";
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
import { HelpTip } from "@/components/runs/admin-editors";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { AiModesCard } from "./ai-modes-card";
import { ManagerModelCard } from "./manager-model-card";
import { bookletIdSchema } from "./contracts";
import {
  blankCanvas,
  blankForm,
  blankLanguage,
  buildBody,
  canvasTypes,
  firstInvalidId,
  formFrom,
  type FormKey,
  type TextKey,
  type ProvisionErrors,
  type ProvisionForm,
  type ProvisionPrefill,
} from "./provision-form";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { radioCard, recordedTime } from "./admin-choice";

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
        <FieldLegend className="flex items-center gap-1 text-sm font-medium">
          Image checks
          <HelpTip label="Image checks">
            {checksHelp[1]} {checksHelp[2]} Books already started keep their
            setting.
          </HelpTip>
        </FieldLegend>
        <RadioGroup
          aria-label="Image checks"
          aria-describedby={saved.state === "valid" ? undefined : `${id}-help`}
          value={String(value)}
          disabled={pending}
          onValueChange={(next) => setValue(next === "2" ? 2 : 1)}
          className="grid gap-3 sm:grid-cols-2"
        >
          {([1, 2] as const).map((option) => (
            <FieldLabel
              key={option}
              htmlFor={`${id}-${option}`}
              className={radioCard}
            >
              <RadioGroupItem id={`${id}-${option}`} value={String(option)} />
              {option === 1 ? "One check" : "Two checks"}
            </FieldLabel>
          ))}
        </RadioGroup>
        {saved.state !== "valid" && (
          <FieldDescription id={`${id}-help`}>
            {saved.state === "invalid"
              ? "The saved value is invalid: new productions cannot start until you save one."
              : "None saved: new productions use one check."}
          </FieldDescription>
        )}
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
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor={fieldId}>Published catalog ID</FieldLabel>
              <HelpTip label="Published catalog ID">
                Enter the full consumption catalog ID listed in Commerce.
              </HelpTip>
            </div>
            <Input
              id={fieldId}
              dir="ltr"
              value={catalogId}
              readOnly={pending}
              maxLength={128}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? fieldId + "-error" : undefined}
              onChange={(event) => {
                setCatalogId(event.target.value);
                setError(null);
              }}
            />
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

function PolicyCard({
  policy,
  onReprovision,
  note,
}: {
  policy: Policy;
  onReprovision?: () => void;
  note?: string;
}) {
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
        {policy.current ? (
          <>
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
                      setValues((old) => ({
                        ...old,
                        [key]: event.target.value,
                      }));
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
          </>
        ) : onReprovision ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" onClick={onReprovision}>
              Re-provision
            </Button>
            <HelpTip label="Re-provision">
              Fills the form above with this policy’s settings for the Manager’s
              current configuration.
            </HelpTip>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{note}</p>
        )}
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
type Manager = View["managers"][number];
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
type RowColumn<T> = {
  key: keyof T & string;
  label: string;
  numeric?: boolean;
  options?: readonly { value: string; label: string }[];
};

/**
 * A capacity list as rows of typed fields with add and remove, the same pattern
 * as the Administration settings lists. The first box carries the list's id, so
 * an error can move focus to it.
 */
function RowList<T extends Record<string, string>>({
  id,
  label,
  item,
  rows,
  blank,
  columns,
  error,
  rowErrors,
  disabled,
  onChange,
  onClearCellError,
  onRemoveRow,
}: {
  id: string;
  label: string;
  item: string;
  rows: T[];
  blank: T;
  columns: RowColumn<T>[];
  error?: string;
  rowErrors?: Partial<Record<keyof T & string, boolean>>[];
  disabled: boolean;
  onChange: (rows: T[]) => void;
  onClearCellError: (index: number, key: keyof T & string) => void;
  onRemoveRow: (index: number) => void;
}) {
  const set = (index: number, key: keyof T & string, value: string) => {
    onChange(
      rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)),
    );
    onClearCellError(index, key);
  };
  return (
    <FieldSet className="gap-2">
      <FieldLegend variant="label">{label}</FieldLegend>
      {rows.map((row, index) => (
        <div
          key={index}
          className="grid grid-cols-2 items-end gap-3 rounded-lg border p-3 sm:grid-cols-[repeat(var(--cols),minmax(0,1fr))_auto]"
          style={{ ["--cols" as string]: columns.length }}
        >
          {columns.map((column, at) => {
            const cell =
              index === 0 && at === 0 ? id : `${id}-${index}-${column.key}`;
            const cellError = Boolean(rowErrors?.[index]?.[column.key]);
            return (
              <Field
                key={column.key}
                data-invalid={cellError}
                className="gap-1"
              >
                <FieldLabel htmlFor={cell}>{column.label}</FieldLabel>
                {column.options ? (
                  <Select
                    value={row[column.key]}
                    disabled={disabled}
                    onValueChange={(value) => set(index, column.key, value)}
                  >
                    <SelectTrigger
                      id={cell}
                      className="w-full"
                      aria-invalid={cellError}
                      aria-describedby={cellError ? `${id}-error` : undefined}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {column.options.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id={cell}
                    dir="ltr"
                    inputMode={column.numeric ? "numeric" : undefined}
                    maxLength={column.numeric ? 6 : 35}
                    value={row[column.key]}
                    readOnly={disabled}
                    aria-invalid={cellError}
                    aria-describedby={cellError ? `${id}-error` : undefined}
                    onChange={(event) =>
                      set(index, column.key, event.target.value)
                    }
                  />
                )}
              </Field>
            );
          })}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="col-span-2 justify-self-start sm:col-span-1"
            disabled={disabled || rows.length === 1}
            aria-label={`Remove ${item} ${index + 1}`}
            onClick={() => {
              onChange(rows.filter((_, i) => i !== index));
              onRemoveRow(index);
            }}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        disabled={disabled || rows.length >= 20}
        onClick={() => onChange([...rows, blank])}
      >
        Add {item}
      </Button>
      <FieldError id={`${id}-error`}>{error}</FieldError>
    </FieldSet>
  );
}
const provisionId = (key: string) => `provision-${key}`;

function ProvisionCard({
  managers,
  prefill,
  truncated,
  dirtyRef,
}: {
  managers: Manager[];
  prefill: ProvisionPrefill | null;
  truncated: boolean;
  dirtyRef: RefObject<boolean>;
}) {
  const router = useRouter();
  const [form, setForm] = useState(() =>
    prefill ? formFrom(prefill) : blankForm,
  );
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

  const built = buildBody(form);
  const key = built.body ? JSON.stringify(built.body) : "";
  const shown = preview && preview.key === key ? preview.result : null;
  const dirty = JSON.stringify(form) !== JSON.stringify(blankForm);
  useLeaveGuard({ dirty });
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);

  function change<K extends FormKey>(name: K, value: ProvisionForm[K]) {
    setForm((old) => ({ ...old, [name]: value }));
    if (name !== "canvases" && name !== "languages") {
      setErrors((old) => ({ ...old, [name]: undefined }));
    }
    // An unknown outcome stays until a reload or a new preview.
    setNotice((old) => (old?.unknown ? old : null));
  }

  function updateRowErrors(
    listKey: "canvases" | "languages",
    rowsKey: "canvasRows" | "languageRows",
    index: number,
    cellKey?: string,
    removed = false,
  ) {
    setErrors((old) => {
      const currentRows = old[rowsKey];
      if (!currentRows) return { ...old, [listKey]: undefined };
      const nextRows = removed
        ? currentRows.filter((_, i) => i !== index)
        : currentRows.map((row, i) =>
            i === index && cellKey ? { ...row, [cellKey]: false } : row,
          );
      const stillInvalid = nextRows.some((row) =>
        Object.values(row).some(Boolean),
      );
      return {
        ...old,
        [listKey]: stillInvalid ? old[listKey] : undefined,
        [rowsKey]: stillInvalid ? (nextRows as typeof currentRows) : undefined,
      };
    });
  }

  async function run(apply: boolean) {
    if (pending) return;
    if (!built.body) {
      setErrors(built.errors);
      const firstId = firstInvalidId(built.errors);
      if (firstId) document.getElementById(firstId)?.focus();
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
                ...built.body,
                expectedRevision: shown.revision,
                expectedSuite: shown.suiteFingerprint,
                apply: true,
              }
            : { ...built.body, apply: false },
      });
      if (apply) {
        setPreview(null);
        setForm(blankForm);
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

  const described = (name: FormKey, help: boolean) =>
    [
      help ? `${provisionId(name)}-help` : "",
      errors[name] ? `${provisionId(name)}-error` : "",
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const text = (
    name: TextKey,
    label: string,
    help?: string,
    numeric = true,
  ) => (
    <Field data-invalid={Boolean(errors[name])}>
      <FieldLabel htmlFor={provisionId(name)}>{label}</FieldLabel>
      <Input
        id={provisionId(name)}
        dir="ltr"
        inputMode={numeric ? "numeric" : undefined}
        value={form[name]}
        readOnly={Boolean(pending)}
        maxLength={numeric ? 6 : 256}
        aria-invalid={Boolean(errors[name])}
        aria-describedby={described(name, Boolean(help))}
        onChange={(event) => change(name, event.target.value)}
      />
      {help && (
        <FieldDescription id={`${provisionId(name)}-help`}>
          {help}
        </FieldDescription>
      )}
      <FieldError id={`${provisionId(name)}-error`}>{errors[name]}</FieldError>
    </Field>
  );
  const eligible = managers.filter((m) => !m.reason).length;

  return (
    <Card className="shadow-none" id="provision-card">
      <CardHeader>
        <CardTitle
          role="heading"
          aria-level={2}
          className="flex items-center gap-1"
        >
          Provision workflow policy
          <HelpTip label="Provision workflow policy">
            Reads the chosen Manager and its six specialist publications back
            from Dify, checks them and binds them to an execution profile.
          </HelpTip>
        </CardTitle>
        <CardDescription>
          Preview first; provisioning writes once and can’t be edited.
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
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault();
            void run(false);
          }}
        >
          <Field data-invalid={Boolean(errors.orchestratorId)}>
            <div className="flex items-center gap-1">
              <FieldLabel htmlFor={provisionId("orchestratorId")}>
                Manager
              </FieldLabel>
              <HelpTip label="Manager">
                Greyed-out apps say why they cannot be the Manager. Disable any
                earlier Manager for the same profile first.
              </HelpTip>
            </div>
            <Select
              value={form.orchestratorId}
              disabled={Boolean(pending)}
              onValueChange={(value) => change("orchestratorId", value)}
            >
              <SelectTrigger
                id={provisionId("orchestratorId")}
                className="w-full sm:max-w-md"
                aria-invalid={Boolean(errors.orchestratorId)}
                aria-describedby={described("orchestratorId", true)}
              >
                <SelectValue placeholder="Choose the registered Manager" />
              </SelectTrigger>
              <SelectContent>
                {managers.map((manager) => (
                  <SelectItem
                    key={manager.id}
                    value={manager.id}
                    disabled={Boolean(manager.reason)}
                  >
                    {manager.name}
                    {manager.reason ? ` · ${manager.reason}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription id={`${provisionId("orchestratorId")}-help`}>
              {managers.length === 0
                ? "No Dify apps are registered. Register the Manager in Orchestrators first."
                : `${eligible} of ${truncated ? "the first " : ""}${managers.length} registered Dify apps can be the Manager.`}
            </FieldDescription>
            <FieldError id={`${provisionId("orchestratorId")}-error`}>
              {errors.orchestratorId}
            </FieldError>
          </Field>

          <FieldSet>
            <FieldLegend className="flex items-center gap-1">
              Execution profile
              <HelpTip label="Execution profile">
                Capacity is fixed for each profile revision. To change it, use a
                new revision.
              </HelpTip>
            </FieldLegend>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              {text("profileId", "Profile ID", undefined, false)}
              {text("profileRevision", "Profile revision")}
              {text("maxStoryPages", "Story pages, at most")}
              {text("maxPanelsPerPage", "Panels a page, at most")}
              {text("maxCharacters", "Characters, at most")}
              {text("maxLocations", "Locations, at most")}
              {text("maxStyleSamples", "Style samples, at most")}
              <Field orientation="horizontal" className="self-end pb-2">
                <Checkbox
                  id={provisionId("coverSupported")}
                  checked={form.coverSupported}
                  disabled={Boolean(pending)}
                  onCheckedChange={(value) =>
                    change("coverSupported", value === true)
                  }
                />
                <FieldLabel htmlFor={provisionId("coverSupported")}>
                  Supports a cover
                </FieldLabel>
              </Field>
            </div>
            <RowList
              id={provisionId("canvases")}
              label="Canvas sizes"
              item="canvas"
              rows={form.canvases}
              blank={blankCanvas}
              columns={[
                { key: "width", label: "Width (px)", numeric: true },
                { key: "height", label: "Height (px)", numeric: true },
                {
                  key: "mime",
                  label: "Image type",
                  options: canvasTypes.map((value) => ({
                    value,
                    label: value.replace("image/", "").toUpperCase(),
                  })),
                },
              ]}
              error={errors.canvases}
              rowErrors={errors.canvasRows}
              disabled={Boolean(pending)}
              onChange={(rows) => change("canvases", rows)}
              onClearCellError={(index, cellKey) =>
                updateRowErrors("canvases", "canvasRows", index, cellKey)
              }
              onRemoveRow={(index) =>
                updateRowErrors(
                  "canvases",
                  "canvasRows",
                  index,
                  undefined,
                  true,
                )
              }
            />
            <RowList
              id={provisionId("languages")}
              label="Languages"
              item="language"
              rows={form.languages}
              blank={blankLanguage}
              columns={[
                { key: "tag", label: "Language tag" },
                {
                  key: "direction",
                  label: "Direction",
                  options: [
                    { value: "ltr", label: "Left to right" },
                    { value: "rtl", label: "Right to left" },
                  ],
                },
              ]}
              error={errors.languages}
              rowErrors={errors.languageRows}
              disabled={Boolean(pending)}
              onChange={(rows) => change("languages", rows)}
              onClearCellError={(index, cellKey) =>
                updateRowErrors("languages", "languageRows", index, cellKey)
              }
              onRemoveRow={(index) =>
                updateRowErrors(
                  "languages",
                  "languageRows",
                  index,
                  undefined,
                  true,
                )
              }
            />
          </FieldSet>

          <FieldSet>
            <FieldLegend className="flex items-center gap-1">
              Retry defaults
              <HelpTip label="Retry defaults">
                Extra automatic attempts, 0 to 10. You can change these later on
                the policy.
              </HelpTip>
            </FieldLegend>
            <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {fields.map(({ key, label }) => (
                <div key={key}>{text(key, label)}</div>
              ))}
            </div>
          </FieldSet>

          <FieldSet>
            <FieldLegend className="flex items-center gap-1">
              Image checks
              <HelpTip label="Image checks">
                {checksHelp[1]} {checksHelp[2]}
              </HelpTip>
            </FieldLegend>
            <RadioGroup
              aria-label="Image checks for new policy"
              value={String(form.imageChecks)}
              disabled={Boolean(pending)}
              onValueChange={(v) => change("imageChecks", v === "2" ? 2 : 1)}
            >
              {([1, 2] as const).map((n) => (
                <FieldLabel key={n} className={radioCard}>
                  <RadioGroupItem value={String(n)} />
                  {n === 1 ? "One check" : "Two checks"}
                </FieldLabel>
              ))}
            </RadioGroup>
          </FieldSet>
          <FieldSet>
            <FieldLegend className="flex items-center gap-1">
              Reviewer policy
              <HelpTip label="Reviewer policy">
                The reviewer publication itself comes from Dify.
              </HelpTip>
            </FieldLegend>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              {text("reviewerId", "Policy ID", undefined, false)}
              {text("reviewerRevision", "Policy revision")}
            </div>
          </FieldSet>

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
  const [prefill, setPrefill] = useState<{
    count: number;
    value: ProvisionPrefill;
  } | null>(null);
  const [confirming, setConfirming] = useState<ProvisionPrefill | null>(null);
  const current = initial.policies.filter((p) => p.current);
  const earlier = initial.policies.filter((p) => !p.current);
  const provisionDirty = useRef(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const replacedRef = useRef(false);

  const applyPrefill = (value: ProvisionPrefill) => {
    setPrefill((old) => ({
      count: (old?.count ?? 0) + 1,
      value,
    }));
    requestAnimationFrame(() =>
      document.getElementById(provisionId("orchestratorId"))?.focus(),
    );
  };

  // Re-provision repeats a stale policy for the Manager's current configuration.
  // Otherwise the row says why it can't.
  const reprovision = (policy: Policy): { run?: () => void; note: string } => {
    if (policy.imageChecksState === "invalid")
      return {
        note: "The saved image check count is invalid. Choose the correct count in a new policy.",
      };
    const settings = policy.settings;
    if (!settings)
      return {
        note: "Can’t be re-provisioned because its capacity or reviewer is missing.",
      };
    if (
      current.some(
        (c) =>
          c.orchestratorId === policy.orchestratorId &&
          c.profileId === policy.profileId &&
          c.profileRevision === policy.profileRevision,
      )
    )
      return {
        note: "A policy for the Manager’s current configuration already exists.",
      };
    const manager = initial.managers.find(
      (m) => m.id === policy.orchestratorId,
    );
    if (!manager || manager.reason)
      return {
        note: `Can’t be re-provisioned: ${manager?.reason ?? "its Manager is no longer registered."}`,
      };
    return {
      note: "",
      run: () => {
        const next = { orchestratorId: policy.orchestratorId, settings };
        if (provisionDirty.current) {
          triggerRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          setConfirming(next);
          return;
        }
        applyPrefill(next);
      },
    };
  };
  return (
    <div className="page-stack">
      <AiModesCard initial={initial.aiModes} simulated={initial.simulated} />
      <ManagerModelCard initial={initial.managerModel} />
      <DefaultPackageCard initial={initial.defaultPackage} />
      <ProvisionCard
        key={prefill?.count ?? 0}
        managers={initial.managers}
        truncated={initial.managersTruncated}
        prefill={prefill?.value ?? null}
        dirtyRef={provisionDirty}
      />
      {current.length === 0 ? (
        <EmptyState
          title="No current booklet policy"
          description={
            earlier.length
              ? "Every policy uses an earlier Manager configuration. Re-provision one below, or provision a new one above."
              : "Provision a workflow policy above. Booklets cannot start until one exists with capacity and retry defaults."
          }
        />
      ) : (
        current.map((policy) => <PolicyCard key={policy.id} policy={policy} />)
      )}
      {earlier.length > 0 && (
        <details className="space-y-4">
          <summary className="cursor-pointer font-medium">
            Earlier policies ({earlier.length})
          </summary>
          <p className="text-sm text-muted-foreground">
            These use an earlier Manager configuration, so new productions don’t
            use them.
          </p>
          {earlier.map((policy) => {
            const { run, note } = reprovision(policy);
            return (
              <PolicyCard
                key={policy.id}
                policy={policy}
                onReprovision={run}
                note={note}
              />
            );
          })}
        </details>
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
                    <TableCell>{recordedTime(row.at)}</TableCell>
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
      <AlertDialog
        open={Boolean(confirming)}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (replacedRef.current) {
              replacedRef.current = false;
              document.getElementById(provisionId("orchestratorId"))?.focus();
            } else if (triggerRef.current?.isConnected) {
              triggerRef.current.focus();
            }
            triggerRef.current = null;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              Replace typed provisioning settings?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Replace what you typed in Provision workflow policy with this
              policy’s settings?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!confirming) return;
                replacedRef.current = true;
                applyPrefill(confirming);
                setConfirming(null);
              }}
            >
              Replace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
