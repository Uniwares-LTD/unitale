// Typed provisioning form for Administration › Booklets. Pure, so the round trip
// from a stored policy back to the same request is testable.
import { z } from "zod";
import { bookletIdSchema, executionCapacitySchema } from "./contracts";

type Capacity = z.infer<typeof executionCapacitySchema>;
type Defaults = { paidLlm: number; paidImage: number; nonPaid: number };
export type Settings = {
  capacity: Capacity;
  imageChecks: 1 | 2;
  retryDefaults: Defaults | null;
  reviewer: { id: string; revision: number };
};
const retryKeys = ["paidLlm", "paidImage", "nonPaid"] as const;

// Canvases and languages are rows of typed fields, like the settings lists.
export type CanvasRow = { width: string; height: string; mime: string };
export type LanguageRow = { tag: string; direction: string };
export const canvasTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export const blankCanvas: CanvasRow = {
  width: "",
  height: "",
  mime: "image/png",
};
export const blankLanguage: LanguageRow = { tag: "", direction: "ltr" };

// Every value as typed, so half-finished numbers stay on screen.
export type ProvisionForm = {
  orchestratorId: string;
  profileId: string;
  profileRevision: string;
  maxStoryPages: string;
  coverSupported: boolean;
  maxCharacters: string;
  maxLocations: string;
  maxPanelsPerPage: string;
  maxStyleSamples: string;
  canvases: CanvasRow[];
  languages: LanguageRow[];
  paidLlm: string;
  paidImage: string;
  nonPaid: string;
  imageChecks: 1 | 2;
  reviewerId: string;
  reviewerRevision: string;
};
export type FormKey = keyof ProvisionForm;
/** The fields typed into a single text box. */
export type TextKey = {
  [K in FormKey]: ProvisionForm[K] extends string ? K : never;
}[FormKey];
export type CanvasRowError = Partial<Record<keyof CanvasRow, boolean>>;
export type LanguageRowError = Partial<Record<keyof LanguageRow, boolean>>;
export type ProvisionErrors = Partial<Record<FormKey, string>> & {
  canvasRows?: CanvasRowError[];
  languageRows?: LanguageRowError[];
};
export type ProvisionPrefill = { orchestratorId: string; settings: Settings };

export const blankForm: ProvisionForm = {
  orchestratorId: "",
  profileId: "",
  profileRevision: "",
  maxStoryPages: "",
  coverSupported: false,
  maxCharacters: "",
  maxLocations: "",
  maxPanelsPerPage: "",
  maxStyleSamples: "",
  canvases: [blankCanvas],
  languages: [blankLanguage],
  paidLlm: "",
  paidImage: "",
  nonPaid: "",
  imageChecks: 1,
  reviewerId: "",
  reviewerRevision: "",
};

/** The form for a stored policy, so its capacity is repeated exactly. */
export function formFrom({
  orchestratorId,
  settings,
}: ProvisionPrefill): ProvisionForm {
  const { capacity, retryDefaults, reviewer } = settings;
  return {
    orchestratorId,
    profileId: capacity.id,
    profileRevision: String(capacity.revision),
    maxStoryPages: String(capacity.maxStoryPages),
    coverSupported: capacity.coverSupported,
    maxCharacters: String(capacity.maxCharacters),
    maxLocations: String(capacity.maxLocations),
    maxPanelsPerPage: String(capacity.maxPanelsPerPage),
    maxStyleSamples: String(capacity.maxStyleSamples),
    canvases: capacity.canvases.map((c) => ({
      width: String(c.width),
      height: String(c.height),
      mime: c.mime,
    })),
    languages: capacity.languages.map((l) => ({
      tag: l.tag,
      direction: l.direction,
    })),
    paidLlm: String(retryDefaults?.paidLlm ?? ""),
    paidImage: String(retryDefaults?.paidImage ?? ""),
    nonPaid: String(retryDefaults?.nonPaid ?? ""),
    imageChecks: settings.imageChecks,
    reviewerId: reviewer.id,
    reviewerRevision: String(reviewer.revision),
  };
}

const whole = (value: string) =>
  /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
const capacityKeys: Record<string, FormKey> = {
  id: "profileId",
  revision: "profileRevision",
  maxStoryPages: "maxStoryPages",
  maxCharacters: "maxCharacters",
  maxLocations: "maxLocations",
  maxPanelsPerPage: "maxPanelsPerPage",
  maxStyleSamples: "maxStyleSamples",
  canvases: "canvases",
  languages: "languages",
};
const fieldMessages: Partial<Record<FormKey, string>> = {
  profileId: "Use letters, numbers, dots, colons, dashes or underscores.",
  profileRevision: "Enter a whole number of 1 or more.",
  maxStoryPages: "Enter a whole number of 1 or more.",
  maxCharacters: "Enter a whole number of 0 or more.",
  maxLocations: "Enter a whole number of 0 or more.",
  maxPanelsPerPage: "Enter a whole number of 1 or more.",
  maxStyleSamples: "Enter a whole number of 1 or more.",
  canvases: "Give every canvas a whole width and height of 1 or more.",
  languages: "Give every language a tag such as en, ar or pt-BR.",
  reviewerId: "Use letters, numbers, dots, colons, dashes or underscores.",
  reviewerRevision: "Enter a whole number of 1 or more.",
};

/** Builds the unchanged provisioning request body, or the errors per field. */
export function buildBody(form: ProvisionForm) {
  const errors: ProvisionErrors = {};
  if (!form.orchestratorId) errors.orchestratorId = "Choose the Manager.";
  const canvases = form.canvases.map((row) => ({
    width: whole(row.width),
    height: whole(row.height),
    mime: row.mime,
  }));
  const languages = form.languages.map((row) => ({
    tag: row.tag.trim(),
    direction: row.direction,
  }));
  const capacity = executionCapacitySchema.safeParse({
    id: form.profileId.trim(),
    revision: whole(form.profileRevision),
    maxStoryPages: whole(form.maxStoryPages),
    coverSupported: form.coverSupported,
    maxCharacters: whole(form.maxCharacters),
    maxLocations: whole(form.maxLocations),
    maxPanelsPerPage: whole(form.maxPanelsPerPage),
    maxStyleSamples: whole(form.maxStyleSamples),
    canvases,
    languages,
  });
  const canvasRows: CanvasRowError[] = form.canvases.map(() => ({}));
  const languageRows: LanguageRowError[] = form.languages.map(() => ({}));
  let hasCanvasRowError = false;
  let hasLanguageRowError = false;
  if (!capacity.success)
    for (const issue of capacity.error.issues) {
      const top = String(issue.path[0]);
      const key = capacityKeys[top];
      if (key) errors[key] = fieldMessages[key];
      const row = issue.path[1];
      const col = issue.path[2];
      if (
        top === "canvases" &&
        typeof row === "number" &&
        row in canvasRows &&
        (col === "width" || col === "height" || col === "mime")
      ) {
        canvasRows[row][col] = true;
        hasCanvasRowError = true;
      } else if (
        top === "languages" &&
        typeof row === "number" &&
        row in languageRows &&
        (col === "tag" || col === "direction")
      ) {
        languageRows[row][col] = true;
        hasLanguageRowError = true;
      }
    }
  if (hasCanvasRowError) errors.canvasRows = canvasRows;
  if (hasLanguageRowError) errors.languageRows = languageRows;
  const retryDefaults = {} as Defaults;
  for (const key of retryKeys) {
    const value = whole(form[key]);
    if (Number.isNaN(value) || value > 10)
      errors[key] = "Enter a whole number from 0 to 10.";
    else retryDefaults[key] = value;
  }
  const reviewerId = bookletIdSchema.safeParse(form.reviewerId.trim());
  if (!reviewerId.success) errors.reviewerId = fieldMessages.reviewerId;
  const reviewerRevision = whole(form.reviewerRevision);
  if (!(reviewerRevision >= 1))
    errors.reviewerRevision = fieldMessages.reviewerRevision;
  if (Object.keys(errors).length || !capacity.success || !reviewerId.success)
    return { errors, body: null };
  return {
    errors,
    body: {
      orchestratorId: form.orchestratorId,
      capacity: capacity.data,
      imageChecks: form.imageChecks,
      retryDefaults,
      reviewer: { id: reviewerId.data, revision: reviewerRevision },
    },
  };
}

const formOrder = Object.keys(blankForm) as FormKey[];
const canvasColumns: (keyof CanvasRow)[] = ["width", "height", "mime"];
const languageColumns: (keyof LanguageRow)[] = ["tag", "direction"];

/** Returns the DOM id of the first invalid control, scoping into row lists. */
export function firstInvalidId(
  errors: ProvisionErrors,
  prefix = "provision",
): string | null {
  for (const key of formOrder) {
    if (!errors[key]) continue;
    const base = `${prefix}-${key}`;
    if (key === "canvases" && errors.canvasRows) {
      for (let i = 0; i < errors.canvasRows.length; i++) {
        const col = canvasColumns.find((c) => errors.canvasRows?.[i]?.[c]);
        if (col)
          return i === 0 && col === "width" ? base : `${base}-${i}-${col}`;
      }
    }
    if (key === "languages" && errors.languageRows) {
      for (let i = 0; i < errors.languageRows.length; i++) {
        const col = languageColumns.find((c) => errors.languageRows?.[i]?.[c]);
        if (col) return i === 0 && col === "tag" ? base : `${base}-${i}-${col}`;
      }
    }
    return base;
  }
  return null;
}
