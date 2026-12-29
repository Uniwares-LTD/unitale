import "server-only";
import { fingerprint, canonical } from "../foundation/canonical";
import { bookletConflict } from "./context";

/**
 * The picture Prepare, computed by the app (#64, R10 exception).
 *
 * A faithful port of the image executor package's `validate` code for operation
 * "prepare" (docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml).
 * That route is pure code: it validates the request and builds the prompt, with no model,
 * provider or tool call. The result is byte-identical canonical content, because the prompt
 * and the `prepared` object feed the Generate's request hash. A failed check throws a
 * refusal and nothing is stored.
 *
 * One package check is not ported: the original's `nativeFileId` per reference, and the
 * count of attached files against the references. The registered request does not carry
 * them. The Manager cannot cause a mismatch: the app attaches each original itself (the
 * exchange reply carries the stored bytes, in the request's order, after checking their
 * hash and size, refusing with "Retain the original again"), and the Manager's `bind` node copies the
 * Dify file IDs in order; a count mismatch there is an integrity fault that ends the Run.
 * What remains is a store failure, which the exchange refuses when it attaches the
 * originals to the Generate reply, so nothing more can be checked at dispatch. The Generate
 * child still runs the package's own check before drawing.
 */
type Obj = Record<string, unknown>;
const refuse = (message: string): never => {
  throw bookletConflict("Correct the picture preparation: " + message + ".");
};
const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Python truthiness of a JSON value. */
const truthy = (value: unknown) =>
  !(
    value === undefined ||
    value === null ||
    value === false ||
    value === 0 ||
    value === "" ||
    (Array.isArray(value) && value.length === 0) ||
    (isObj(value) && Object.keys(value).length === 0)
  );
/** `value[key]` of the package code: a missing key is a refusal. */
const need = (value: unknown, key: string): unknown => {
  if (!isObj(value) || !Object.hasOwn(value, key))
    return refuse(`${key} is missing`);
  return value[key];
};
/** `value.get(key)` of the package code. */
const get = (value: unknown, key: string): unknown => {
  if (!isObj(value)) return refuse("an object was expected");
  return value[key];
};
/** The package encodes what it hashes as UTF-8, which fails on a lone surrogate. */
const wellFormed = (value: unknown): void => {
  if (typeof value === "string") {
    if (!value.isWellFormed()) refuse("text is not well-formed Unicode");
  } else if (Array.isArray(value)) value.forEach(wellFormed);
  else if (isObj(value))
    for (const [key, item] of Object.entries(value)) {
      wellFormed(key);
      wellFormed(item);
    }
};
const canon = (value: unknown) => (wellFormed(value), canonical(value));
const digest = (value: unknown) => (wellFormed(value), fingerprint(value));
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const identity = (ref: unknown) =>
  Object.fromEntries(
    Object.entries(isObj(ref) ? ref : {}).filter(
      ([key]) => key !== "nativeFileId" && key !== "url",
    ),
  );
const allowed = new Set([
  "contractVersion",
  "invocationId",
  "callId",
  "service",
  "operation",
  "intent",
  "items",
  "sources",
  "references",
  "constraints",
]);

/** The result the package's `prepare` route returns, or a refusal. */
export function prepareResult(request: unknown): Obj {
  if (!isObj(request)) return refuse("the request is not an object");
  if (
    Buffer.byteLength(JSON.stringify(request)) > 262144 ||
    request.contractVersion !== 2 ||
    request.service !== "image-executor"
  )
    refuse("invalid image request, version or capacity");
  if (Object.keys(request).some((key) => !allowed.has(key)))
    refuse("private or unsupported child fields");
  if (
    !truthy(request.invocationId) ||
    !truthy(request.callId) ||
    typeof request.intent !== "string" ||
    !["create", "revise"].includes(request.intent)
  )
    refuse("image invocation identity and intent are required");
  if (request.operation !== "prepare") refuse("this is not a preparation");
  const items = request.items === undefined ? [] : request.items;
  if (!Array.isArray(items) || items.length !== 1)
    refuse("send one explicitly scoped image call");
  const item = (items as unknown[])[0];
  const data = need(item, "input");
  const refs = request.references === undefined ? [] : request.references;
  if (!Array.isArray(refs) || refs.length > 16)
    return refuse("original reference capacity exceeded");
  const seen = new Set<string>();
  for (const ref of refs) {
    const assetId = get(ref, "assetId");
    const sha256 = get(ref, "sha256");
    const bytes = get(ref, "bytes");
    const key = canonical([assetId, sha256]);
    if (
      !truthy(assetId) ||
      !truthy(sha256) ||
      typeof bytes !== "number" ||
      !Number.isInteger(bytes) ||
      !(bytes > 0 && bytes <= 8388608) ||
      seen.has(key)
    )
      refuse("duplicate or oversized original");
    seen.add(key);
  }
  const sourceList = request.sources === undefined ? [] : request.sources;
  if (!Array.isArray(sourceList)) return refuse("sources must be a list");
  const sources = sourceList.map((source) => ({
    artifactId: need(source, "artifactId"),
    revisionId: need(source, "revisionId"),
    contentHash: need(source, "contentHash"),
  }));
  if (
    !sources.length ||
    !["specification", "style", "settings", "imageKind"].every((key) =>
      truthy(get(data, key)),
    )
  )
    refuse(
      "selected specification, style, settings and source identities are required",
    );
  const contents = sourceList.map((source) => get(source, "content"));
  for (const source of sourceList) {
    const content = get(source, "content");
    if (
      content === undefined ||
      content === null ||
      digest(content) !== get(source, "contentHash")
    )
      refuse("image source content or hash mismatch");
  }
  const specification = need(data, "specification");
  const style = need(data, "style");
  if (
    !contents.some((content) => same(content, specification)) ||
    !contents.some((content) => same(content, style))
  )
    refuse(
      "prepare requires the exact selected specification and style content",
    );
  if (get(style, "kind") !== "style") refuse("a style source is required");
  const imageKind = need(data, "imageKind");
  const settings = need(data, "settings");
  const hasLettering = isObj(data) && Object.hasOwn(data, "lettering");
  const lettering: unknown = hasLettering ? (data as Obj).lettering : [];
  if (imageKind === "page") {
    const layouts = contents.filter(
      (content) => get(content, "kind") === "book-layout",
    );
    if (layouts.length !== 1 || get(specification, "kind") !== "page-spec")
      refuse("the selected page layout and specification are required");
    const layout = layouts[0];
    const pages = need(layout, "pages");
    const pageId = need(specification, "pageId");
    const page = Array.isArray(pages)
      ? pages.find((candidate) => same(need(candidate, "id"), pageId))
      : refuse("the layout has no pages");
    const panels = need(specification, "panels");
    const baseline = page === undefined ? null : need(page, "panels");
    if (
      page === undefined ||
      !Array.isArray(panels) ||
      !Array.isArray(baseline) ||
      panels.length !== baseline.length
    )
      refuse("the page is not in the selected layout");
    (panels as unknown[]).forEach((panel, index) => {
      for (const key of ["id", "lettering", "noText"])
        if (!same(need(panel, key), need((baseline as unknown[])[index], key)))
          refuse("the prepared page changed its exact layout or lettering");
    });
    const exact = (panels as unknown[]).flatMap((panel) => {
      const spans = need(panel, "lettering");
      return Array.isArray(spans) ? spans : refuse("lettering must be a list");
    });
    if (
      !same(lettering, exact) ||
      !same(need(settings, "canvas"), need(layout, "canvas"))
    )
      refuse("the prepared lettering or canvas differs from the selected page");
  } else if (get(specification, "kind") !== "image-spec" || truthy(lettering))
    refuse("a reference or sample specification must not invent lettering");
  if (need(settings, "mode") !== (refs.length ? "edit" : "generate"))
    refuse("the generate or edit mode does not match the originals");
  let prompt =
    "Illustrate the supplied specification. Metadata IDs are not visible lettering.\n";
  prompt +=
    "Immutable style:\n" +
    canon(style) +
    "\nSpecification:\n" +
    canon(specification);
  prompt += "\nOrdered original identities:\n" + canon(refs.map(identity));
  if (refs.length) {
    refs.forEach((ref, i) => {
      const match = sourceList.find((source) => {
        const content = get(source, "content");
        const asset = isObj(content) ? get(content, "asset") : undefined;
        return (
          isObj(content) &&
          get(content, "kind") === "reference" &&
          isObj(asset) &&
          get(asset, "assetId") === get(ref, "assetId") &&
          get(asset, "sha256") === get(ref, "sha256")
        );
      });
      const label =
        isObj(match) && typeof get(match, "artifactId") === "string"
          ? (get(match, "artifactId") as string)
          : String(get(ref, "assetId"));
      prompt += "\nAttached picture " + String(i) + " shows " + label + ".";
    });
    // A character's picture often shows the others too, in looks since changed (#251).
    prompt +=
      "\nUnless the specification or a correction asks otherwise, copy the look of anyone with a picture of their own only from that picture, even where another picture shows them differently.";
  }
  const feedback = get(item, "feedback");
  const trimmedFeedback =
    typeof feedback === "string"
      ? feedback.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "")
      : "";
  if (get(request, "intent") === "revise" && trimmedFeedback)
    prompt += "\nCorrect this:\n" + trimmedFeedback + "\n";
  prompt +=
    "\nRender only the following exact visible lettering, preserving Unicode and whitespace. No added labels or IDs.\n";
  const spans: unknown[] = Array.isArray(lettering)
    ? lettering
    : lettering === "" || (isObj(lettering) && !Object.keys(lettering).length)
      ? []
      : refuse("lettering must be a list");
  for (const span of spans) {
    const text = need(span, "text");
    if (typeof text !== "string") refuse("lettering text must be text");
    prompt += "Exact text begins:\n" + text + "\nExact text ends.\n";
  }
  if (!spans.length) prompt += "No visible lettering or speech bubbles.\n";
  // Book 1 got quote marks its text never had, and bubbles that read in the wrong order.
  else
    prompt +=
      "Add no quotation marks the exact text lacks. Unless the specification or a correction above asks otherwise, place speech bubbles and captions so they read in the order given, top to bottom and " +
      (contents.some(
        (content) =>
          get(content, "kind") === "book-layout" &&
          get(content, "direction") === "rtl",
      )
        ? "right to left"
        : "left to right") +
      ", and put only dialogue in a bubble whose tail points to its speaker.\n";
  const prepared: Obj = {
    callId: request.callId,
    imageKind,
    prompt,
    settings,
    sources,
    references: refs.map(identity),
  };
  prepared.requestHash = digest(prepared);
  return {
    contractVersion: 2,
    invocationId: request.invocationId,
    callId: request.callId,
    service: request.service,
    operation: "prepare",
    status: "succeeded",
    items: [
      {
        itemId: need(item, "itemId"),
        status: "succeeded",
        prepared,
      },
    ],
  };
}
