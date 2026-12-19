import { z } from "zod";
import { generatedCardSchema, cardRegistry, parseCard } from "../runs/cards";
import { aiPricingSchema } from "../config/ai-pricing";
import { answererSchema } from "./personas";
import { workflowBindingSchema } from "./environment-binding";

export const domainTargetSchema = z.strictObject({
  kind: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  id: z.string().min(1).max(128),
});
export const domainAdapterSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  version: z.string().regex(/^[a-zA-Z0-9.-]{1,32}$/),
});
export const runIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const uuidSchema = z.string().uuid();
// Display statuses returned for runs and attempts; each has a "states" label.
export const runStatuses = [
  "queued",
  "starting",
  "running",
  "awaiting input",
  "reconciling",
  "needs-review",
  "succeeded",
  "partially completed",
  "failed",
  "cancelled",
] as const;
export type RunStatus = (typeof runStatuses)[number];
export const activeRunStatuses: readonly string[] = [
  "queued",
  "starting",
  "running",
  "awaiting input",
  "reconciling",
] satisfies RunStatus[];
export const terminalRunStatuses: readonly string[] = [
  "succeeded",
  "partially completed",
  "failed",
  "cancelled",
] satisfies RunStatus[];
export const inputFieldSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  label: z.string().min(1).max(100),
  kind: z.enum(["text", "paragraph", "number", "select", "file"]),
  required: z.boolean(),
  options: z.array(z.string().max(100)).max(30).default([]),
  maxLength: z.number().int().min(1).max(4000).optional(),
});
export const orchestratorSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    name: z.string().trim().min(1).max(100),
    description: z.string().max(1000),
    order: z.number().int().min(0).max(1000),
    appId: z.string().uuid().optional(),
    workflowId: z.string().uuid().optional(),
    environmentBinding: workflowBindingSchema.optional(),
    keyEnv: z.string().regex(/^DIFY_KEY_[A-Z0-9_]+$/),
    credentialId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    enabled: z.boolean(),
    domainAdapter: domainAdapterSchema.optional(),
    responseMode: z.literal("raw-v1").optional(),
    privateTools: z.array(z.string().max(128)).max(20).optional(),
    contextInput: z.boolean().optional(),
    contextInputName: z.enum(["context", "unibase_context"]).optional(),
    // Only existing workflows may declare these deprecated application fields.
    // Omission preserves accepted snapshots created before native-ID registration.
    legacyInputs: z
      .array(
        z.enum(["unibase_run_id", "unibase_attempt_id", "unibase_recovery"]),
      )
      .max(3)
      .optional(),
    inputs: z
      .array(inputFieldSchema)
      .max(20)
      .refine(
        (fields) =>
          new Set(fields.map((f) => f.name)).size === fields.length &&
          fields.every(
            (f) =>
              !f.name.startsWith("unibase_") &&
              !["constructor", "prototype", "__proto__"].includes(f.name),
          ),
        "Input names must be unique application fields.",
      ),
    pricing: aiPricingSchema.nullable(),
    failureCharging: z
      .enum(["success-only", "verified-usage"])
      .nullable()
      .optional(),
    recovery: z
      .strictObject({
        version: z.string().max(64),
        stages: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(30),
        diagnostic: z.boolean(),
      })
      .nullable(),
  })
  .refine((definition) => !definition.credentialId || !!definition.appId, {
    message: "A managed credential requires its Dify app ID.",
    path: ["appId"],
  })
  .refine(
    (definition) =>
      (!definition.contextInputName || definition.contextInput === true) &&
      (!definition.contextInput ||
        !definition.inputs.some(
          (field) => field.name === privateContextInputName(definition),
        )),
    {
      message:
        "Private context must be server-filled and excluded from public inputs.",
      path: ["contextInputName"],
    },
  );
export type OrchestratorDefinition = z.infer<typeof orchestratorSchema>;

export function privateContextInputName(definition: {
  contextInput?: boolean;
  contextInputName?: "context" | "unibase_context";
}) {
  // Accepted snapshots predating the rename contain only contextInput: true.
  return definition.contextInput
    ? (definition.contextInputName ?? "unibase_context")
    : null;
}

export function publicRunInputs<T>(
  inputs: Record<string, T>,
  definition: {
    contextInput?: boolean;
    contextInputName?: "context" | "unibase_context";
  },
) {
  const privateName = privateContextInputName(definition);
  return Object.fromEntries(
    Object.entries(inputs).filter(
      ([name]) => !name.startsWith("unibase_") && name !== privateName,
    ),
  );
}
export const runStartSchema = z.strictObject({
  key: z.string().uuid(),
  orchestratorId: orchestratorSchema.shape.id,
  configurationKey: z.string().regex(/^[a-f0-9]{64}$/),
  inputs: z.record(z.string(), z.json()),
  answerer: answererSchema.optional(),
  artifactId: z.string().uuid().optional(),
  target: domainTargetSchema.optional(),
});
export const runCommandSchema = z.strictObject({
  key: z.string().uuid(),
  action: z.enum([
    "cancel",
    "restart",
    "recover",
    "test-stage",
    "take-over",
    "retry-application",
  ]),
  attemptId: runIdSchema,
  inputs: z.record(z.string(), z.json()).optional(),
  answerer: answererSchema.optional(),
  stage: z.string().max(64).optional(),
  configurationKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const decisionSubmitSchema = z.strictObject({
  key: z.string().uuid(),
  action: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,19}$/),
  answers: z.record(z.string(), z.json()),
});
export const rawDecisionSubmitSchema = z.strictObject({
  key: z.string().uuid(),
  action: decisionSubmitSchema.shape.action,
  response: z.json(),
});
// The HTTP boundary accepts both wire shapes; the accepted Run snapshot selects
// exactly one of them in the server service, never the browser's payload.
export const decisionRequestSchema = z.union([
  decisionSubmitSchema,
  rawDecisionSubmitSchema,
]);

// Dify paragraph inputs carry strings. Keep text byte-for-byte and encode other
// JSON values exactly once; do not interpret a JSON-looking string as an object.
export const rawResponseTextSchema = z
  .json()
  .transform((response) =>
    typeof response === "string" ? response : JSON.stringify(response),
  )
  .pipe(z.string().max(4000));
export function rawResponseText(value: unknown) {
  return rawResponseTextSchema.parse(value);
}

export function assertRawResponseForm(form: {
  inputs: { type: string; output_variable_name: string }[];
  user_actions: { id: string }[];
}) {
  if (
    form.inputs.length !== 1 ||
    form.inputs[0].type !== "paragraph" ||
    form.inputs[0].output_variable_name !== "response" ||
    !form.user_actions.some((a) => a.id === "continue") ||
    new Set(form.user_actions.map((a) => a.id)).size !==
      form.user_actions.length
  )
    throw new Error(
      "Raw responses need one paragraph input named response and a continue action. Use an LLM after the question to interpret the response.",
    );
}
export const uiPayloadSchema = z
  .strictObject({
    version: z.literal(1),
    approval: z
      .strictObject({
        artifactId: z.string().uuid(),
        revision: z.number().int().positive(),
        contentHash: z.string().regex(/^[a-f0-9]{64}$/),
        action: z.string().min(1).max(20),
        requireHuman: z.boolean().default(false),
      })
      .optional(),
    cards: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
          content: generatedCardSchema,
        }),
      )
      .max(20),
  })
  .refine(
    (v) => new Set(v.cards.map((c) => c.id)).size === v.cards.length,
    "Duplicate card IDs.",
  );
export const resultSchema = z.strictObject({
  version: z.literal(1),
  outcome: z.enum(["success", "failed", "partial"]),
  text: z.string().max(100000),
  cards: uiPayloadSchema.shape.cards,
  images: z
    .array(
      z.strictObject({
        id: z.string().uuid(),
        // Empty once the stored copy replaced the embedded image in the Run
        // evidence; sha256 and assetId then identify that copy.
        base64: z.string().max(12 * 1024 * 1024),
        name: z.string().max(100),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        assetId: z.string().uuid().optional(),
      }),
    )
    .max(10)
    .default([]),
  failure: z.string().max(500).nullable().default(null),
  checkpoint: z
    .strictObject({
      version: z.string().max(64),
      stage: z.string().max(64),
      data: z.record(z.string(), z.json()),
    })
    .nullable()
    .default(null),
});
export function parseResult(outputs: unknown) {
  const values = z.record(z.string(), z.json()).parse(outputs);
  // Dify requires globally unique End output names, including exclusive branches.
  // Draft-only branches use a separate name without losing their partial outcome.
  let candidate =
    values.result ??
    (Object.keys(values).length === 1 ? values.draft_result : undefined);
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      /* Ordinary result text. */
    }
  }
  // A claimed application envelope must validate; malformed rich data never
  // becomes a successful plain-text fallback. Other Dify outputs need no wrapper.
  const structured =
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    "version" in candidate &&
    ("outcome" in candidate || "cards" in candidate || "images" in candidate);
  const entries = Object.entries(values);
  const text = structured
    ? ""
    : entries.length === 1
      ? typeof entries[0][1] === "string"
        ? entries[0][1]
        : JSON.stringify(entries[0][1])
      : entries.length
        ? JSON.stringify(values, null, 2)
        : "";
  const result = resultSchema.parse(
    structured
      ? candidate
      : {
          version: 1,
          outcome: "success",
          text,
          cards: [],
          images: [],
        },
  );
  if (new Set(result.cards.map((c) => c.id)).size !== result.cards.length)
    throw new Error("Duplicate result card IDs");
  return result;
}
export function parseUiForm(content: string) {
  if (!content.includes("{{#$output.response#}}"))
    throw new Error("Missing native response placeholder.");
  const matches = [...content.matchAll(/```unibase-ui\s*\n([\s\S]*?)\n```/g)];
  if (matches.length !== 1) throw new Error("Expected one UI definition.");
  return uiPayloadSchema.parse(JSON.parse(matches[0][1]));
}
export function validateAnswers(
  ui: z.infer<typeof uiPayloadSchema>,
  answers: Record<string, unknown>,
) {
  if (Object.keys(answers).some((id) => !ui.cards.some((c) => c.id === id)))
    throw new Error("Unknown card.");
  const result: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  for (const card of ui.cards) {
    const parsed = parseCard(card.content, true);
    const definition = cardRegistry.get(parsed.type, parsed.version);
    if (!definition.actions.length) continue;
    if (!(card.id in answers)) throw new Error("Complete all cards.");
    result[card.id] = definition.response(
      parsed.data,
      definition.actions[0],
      answers[card.id],
    );
  }
  return result;
}

// Supported Dify 1.17.1 initial-input form controls. This also rejects file lists,
// URLs and unknown controls before an orchestrator can become selectable.
export function difyInitialInputs(parameters: unknown) {
  const parsed = z
    .object({ user_input_form: z.array(z.record(z.string(), z.unknown())) })
    .parse(parameters);
  const kinds = {
    "text-input": "text",
    paragraph: "paragraph",
    number: "number",
    select: "select",
    file: "file",
  } as const;
  return parsed.user_input_form.flatMap((field) =>
    Object.entries(field).map(([kind, value]) => {
      const v = z
        .object({
          variable: z.string(),
          label: z.string(),
          required: z.boolean().default(false),
          options: z.array(z.string()).default([]),
          max_length: z.number().int().nonnegative().optional(),
        })
        .parse(value);
      if (!(kind in kinds)) throw new Error("Unsupported Dify input control");
      return {
        name: v.variable,
        label: v.label,
        required: v.required,
        options: v.options,
        kind: kinds[kind as keyof typeof kinds],
        ...(["text-input", "paragraph"].includes(kind) && v.max_length
          ? { maxLength: Math.min(v.max_length, 4000) }
          : {}),
      };
    }),
  );
}
