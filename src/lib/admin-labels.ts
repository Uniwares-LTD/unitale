// English labels for administrative data; this is not a locale catalog.
const adminStates: Record<string, string> = {
  pending: "Pending",
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  uncertain: "Uncertain",
  waiting: "Waiting",
  answered: "Answered",
  expired: "Expired",
  rejected: "Rejected",
  approved: "Approved",
  active: "Active",
  disabled: "Disabled",
  admin: "Administrator",
  user: "User",
  member: "Member",
  info: "Information",
  warn: "Warning",
  error: "Error",
  blocking: "Blocking",
  warning: "Warning",
  paid: "Paid",
  created: "Created",
  reversed: "Reversed",
  refunded: "Refunded",
  stale: "Stale",
  healthy: "Healthy",
  missing: "Missing",
  maintenance: "Maintenance",
  ai: "AI",
  payments: "Payments",
  runs: "Runs",
  credits: "Credits",
  account: "Account",
  fixed: "Fixed",
  tokens: "Tokens",
  "provider-cost": "Provider cost",
  hybrid: "Hybrid",
  total: "Total",
  split: "Input / output",
  "success-only": "Successful attempts only",
  "verified-usage": "Verified usage",
  classic: "Classic",
  glass: "Glass",
  "soft-blue": "Soft blue",
  ready: "Ready",
  deleting: "Deleting",
  staging: "Uploading",
  light: "Light",
  dark: "Dark",
  system: "System",
  suspended: "Suspended",
  role: "Role",
  status: "Status",
  request: "Request",
  "profile-save": "Profile save",
  "admin-access-change": "Admin access change",
  "admin-profile-edit": "Admin profile edit",
  "credit-adjustment": "Credit adjustment",
  "purchase-simulation-start": "Purchase simulation start",
  "purchase-simulation-event": "Purchase simulation event",
  "stripe-checkout": "Stripe checkout",
  "payment-maintenance": "Payment maintenance",
  "ai-maintenance": "Ai maintenance",
  "mcp-request": "Mcp request",
  "mcp-tool": "Mcp tool",
  "responsiveness-daily": "Responsiveness daily",
  "booklet-step-stopped": "Booklet step stopped",
  "ai-stream-attempt": "AI stream attempt",
  "booklet-step-retried": "Booklet step retried",
  "booklet-abandoned-call": "Booklet abandoned call",
  "booklet-late-result-refused": "Booklet late result refused",
  "booklet-stopped-steps-high": "Booklet stopped steps high",
  "booklet-stop-breaker": "Booklet stop breaker",
  "booklet-step-untimed": "Booklet step untimed",
  "booklet-storage-swept": "Booklet storage swept",
  "booklet-books-erased": "Booklet books erased",
  "booklet-auto-continued": "Booklet auto continued",
  "booklet-auto-continue-refused": "Booklet auto continue refused",
  "server-error": "Server error",
  "request-cancelled": "Request cancelled",
  "browser-error": "Browser error",
  "unhandled-rejection": "Unhandled rejection",
  "route-error": "Route error",
  "global-error": "Global error",
  offline: "Offline",
  online: "Online",
  "worker-ready": "Worker ready",
  "worker-failed": "Worker failed",
  "diagnostics-enabled": "Diagnostics enabled",
  "admin-bootstrap": "Admin bootstrap",
  "access-change": "Access change",
  "ai-resolution": "Ai resolution",
  "ai-cleanup": "Ai cleanup",
  "payment-review": "Payment review",
  starting: "Starting",
  "awaiting input": "Awaiting input",
  reconciling: "Reconciling",
  "partially completed": "Partially completed",
  "needs-review": "Needs review",
  all: "All",
  applying: "Saving",
  applied: "Saved",
  payment: "Payments",
  configured: "Configured",
  live: "Live",
  fake: "Fake (testing)",
  mongo: "MongoDB",
  simulation: "Simulation",
  stripe: "Stripe",
  deleted: "Deleted",
  "diagnostic-grant-requested": "Diagnostic access requested",
  "diagnostic-grant-activated": "Diagnostic access activated",
  "diagnostic-grant-failed": "Diagnostic access failed",
  "diagnostic-grant-revoked": "Diagnostic access revoked",
  "diagnostics-request": "Diagnostics API request",
};
const adminFields: Record<string, string> = {
  public: "Public",
  appName: "App name",
  defaultStyle: "Default style",
  credits: "Credits",
  packs: "Packs",
  holdMinutes: "Hold minutes",
  promotionDays: "Promotion days",
  runs: "Runs",
  enabled: "Enabled",
  pricing: "Pricing",
  failureCharging: "Failure charging",
  concurrentPerAccount: "Concurrent per account",
  reconciliationHours: "Reconciliation hours",
  pollSeconds: "Poll seconds",
  retryBaseSeconds: "Retry base seconds",
  retryMaxSeconds: "Retry max seconds",
  uploadBytes: "Upload size",
  fileBytes: "Resumable file size",
  filesPerAccount: "Files per account",
  uploadBytesPerAccount: "Upload storage per account",
  imageBytes: "Image size",
  imagePixels: "Image pixels",
  cleanupDays: "Cleanup days",
  responsivenessRecording: "Responsiveness recording",
  workerConcurrency: "Worker concurrency",
  imageStepSeconds: "Picture step limit (seconds, 0 = off)",
  otherStepSeconds: "Other step limit (seconds, 0 = off)",
  stoppedStepRetries: "Retries after a stopped step",
  stopBreakerPerHour: "Stopped steps an hour before retries wait",
  stoppedStepsWarn: "Stopped steps a day before a warning",
  mcp: "MCP transport limits",
  execution: "Execution evidence",
  rawLogRetentionDays: "Raw log retention",
  requestBytes: "Maximum request size",
  responseBytes: "Maximum encoded response size",
  toolResultBytes: "Maximum tool result size",
  timeoutMs: "Tool timeout",
  mode: "Mode",
  maxCredits: "Max credits",
  baseCredits: "Base credits",
  usage: "Usage",
  rate: "Rate",
  basis: "Basis",
  creditsPerMillion: "Credits per million",
  inputCreditsPerMillion: "Input credits per million",
  outputCreditsPerMillion: "Output credits per million",
  currency: "Currency",
  creditsPerCurrencyUnit: "Credits per currency unit",
  settings: "Settings",
  externalMcpMappings: "External MCP mappings",
  builtinToolCredentials: "Built-in tool credentials",
};

export function adminStateLabel(value: string | number | null | undefined) {
  const key = String(value ?? "");
  return Object.hasOwn(adminStates, key) ? adminStates[key] : key || "—";
}
export function adminFieldLabel(name: string) {
  return Object.hasOwn(adminFields, name) ? adminFields[name] : name;
}
// Sizes are stored in bytes and typed in the unit shown beside the box.
const KB = 1024;
const MB = 1024 * 1024;
const adminUnits: Record<string, { suffix: string; factor?: number }> = {
  requestBytes: { suffix: "KB", factor: KB },
  responseBytes: { suffix: "KB", factor: KB },
  toolResultBytes: { suffix: "KB", factor: KB },
  timeoutMs: { suffix: "ms" },
  rawLogRetentionDays: { suffix: "days" },
  uploadBytes: { suffix: "MB", factor: MB },
  fileBytes: { suffix: "MB", factor: MB },
  uploadBytesPerAccount: { suffix: "MB", factor: MB },
  imageBytes: { suffix: "MB", factor: MB },
};
export function adminFieldUnit(name: string) {
  return Object.hasOwn(adminUnits, name) ? adminUnits[name] : undefined;
}
// Allowed range per numeric settings field, in stored units; mirrors
// src/lib/contracts/settings.ts and mcp-limits.ts. The server still validates every save.
const adminRanges: Record<string, { min: number; max: number }> = {
  requestBytes: { min: 1024, max: 16 * MB },
  responseBytes: { min: 1024, max: 32 * MB },
  toolResultBytes: { min: 128, max: 16 * MB },
  timeoutMs: { min: 100, max: 120000 },
  rawLogRetentionDays: { min: 1, max: 3650 },
  holdMinutes: { min: 1, max: 1440 },
  promotionDays: { min: 1, max: 3650 },
  concurrentPerAccount: { min: 1, max: 20 },
  reconciliationHours: { min: 1, max: 168 },
  pollSeconds: { min: 2, max: 60 },
  retryBaseSeconds: { min: 2, max: 60 },
  retryMaxSeconds: { min: 60, max: 600 },
  uploadBytes: { min: 1024, max: 20 * MB },
  fileBytes: { min: 1024, max: 1024 * MB },
  filesPerAccount: { min: 1, max: 100_000 },
  uploadBytesPerAccount: { min: 1024, max: 1024 * 1024 * MB },
  imageBytes: { min: 1024, max: 8 * MB },
  imagePixels: { min: 1024, max: 16_000_000 },
  cleanupDays: { min: 1, max: 3650 },
};
export function adminFieldRange(name: string) {
  return Object.hasOwn(adminRanges, name) ? adminRanges[name] : undefined;
}
// One sentence per field, shown behind the information button beside its label.
const adminHelp: Record<string, string> = {
  responsivenessRecording:
    "Record background timing summaries for booklet rounds.",
  workerConcurrency:
    "How many jobs each AI worker follows at once, from 1 to 3.",
  imageStepSeconds:
    "Stop a picture step after 60 to 1,800 seconds. Set 0 to turn off this limit.",
  otherStepSeconds:
    "Stop another specialist step after 60 to 1,800 seconds. Set 0 to turn off this limit.",
  stoppedStepRetries:
    "Extra attempts allowed after a step is stopped, from 0 to 3.",
  stopBreakerPerHour:
    "Number of stopped steps in an hour before automatic retries wait.",
  stoppedStepsWarn: "Number of stopped steps in a day that triggers a warning.",
  appName: "Name used in page titles and the installed app.",
  defaultStyle:
    "Style for people who have not chosen one; their own choice overrides it.",
  requestBytes:
    "Largest MCP request body accepted. Larger requests are rejected.",
  responseBytes:
    "Largest complete MCP response, including protocol overhead. Must be above the tool result size.",
  toolResultBytes:
    "Largest text and image content one tool result may return. Must be below the response size.",
  timeoutMs: "Time a tool call may run before it is stopped with a 504.",
  rawLogRetentionDays:
    "How long raw execution logs are kept when a record sets no retention of its own.",
  packs:
    "Credit packs offered at checkout. Stripe packs need a price, currency and Stripe price ID. Keep the ID of a pack that has been sold.",
  holdMinutes: "How long reserved credits stay held before they are released.",
  promotionDays:
    "Days before granted promotional credits expire. Purchased credits do not expire.",
  enabled: "When off, new Runs are refused with “Runs are disabled.”",
  externalMcpMappings:
    "Approved third-party MCP providers for this environment. Copying a workflow swaps the source ID for the destination; unmapped providers block copying and registration.",
  builtinToolCredentials:
    "Pins a built-in tool provider to one named Dify credential. Create the credential in Dify first; only its name is stored. Leave empty to use Dify's default.",
  mode: "How the charge is worked out: a flat amount, reported tokens, provider cost, or a base charge plus usage.",
  credits: "Credits charged for a successful attempt. 0 makes it free.",
  maxCredits:
    "Most one attempt can cost. This amount is reserved at the start.",
  baseCredits:
    "Fixed credits added to the usage charge. Not charged for failed attempts.",
  basis:
    "Total uses one rate for all tokens. Input / output uses a separate rate for each.",
  creditsPerMillion: "Credits per million tokens, rounded up.",
  inputCreditsPerMillion: "Credits per million input tokens.",
  outputCreditsPerMillion: "Credits per million output tokens.",
  currency:
    "Currency the provider reports cost in, for example USD. A cost in another currency is not charged.",
  creditsPerCurrencyUnit:
    "Credits charged per one unit of provider cost, rounded up.",
  failureCharging:
    "Successful attempts only charges nothing for failed Runs. Verified usage still charges confirmed provider usage, without fixed or base credits.",
  concurrentPerAccount:
    "Unfinished Runs one account may have at once. Further starts are refused.",
  reconciliationHours:
    "Hours to wait for the provider to confirm a job before it goes to administrator review.",
  pollSeconds:
    "Seconds between status checks of a running job, and between refreshes of the Run page.",
  retryBaseSeconds:
    "First delay after a failed attempt. It doubles each time, up to the maximum.",
  retryMaxSeconds: "Longest delay between retries.",
  uploadBytes: "Largest file accepted in one upload request. At most 20 MB.",
  fileBytes:
    "Largest non-image file accepted through resumable uploads. At most 1024 MB.",
  filesPerAccount: "Files one account may keep. Further uploads are refused.",
  uploadBytesPerAccount: "Total storage one account may use for its files.",
  imageBytes:
    "Largest image a Run may return. Larger images fail. At most 8 MB.",
  imagePixels:
    "Most pixels (width × height) in an uploaded or returned image. At most 16,000,000.",
  cleanupDays:
    "Age prefilled in the Operations cleanup tool. Nothing is removed automatically.",
};
export function adminFieldHelp(name: string) {
  return Object.hasOwn(adminHelp, name) ? adminHelp[name] : undefined;
}
// Orchestrators page help, one sentence each.
export const orchestratorHelp = {
  difyAppId: "The app's identifier in the connected Dify workspace.",
  orchestratorId:
    "This application's own identifier for the registered orchestrator, given when the workflow is registered here.",
  registeredVersion:
    "The Dify workflow version this environment runs. Re-register to pick another published version.",
  copiedFrom:
    "The Dify app version this environment's copy was made from. The source stays unchanged.",
  mcp: "The MCP connection Dify uses to call this application. Shown as verified when the app is Ready; otherwise registration must verify it again.",
  environment:
    "The environment this Dify app belongs to. Only apps owned by this environment can be registered here; others must be copied first.",
  copy: "Creates a copy of the chosen published version for this environment. The source app stays unchanged.",
  environmentRule:
    "This environment can register only Dify apps it created or copied. Apps from other environments must be copied first, so environments never share one app.",
  create:
    "Imports the chosen starter into Dify as a new app for this environment, publishes it and registers it here. Templates that need knowledge or models in Dify stop at Setup required.",
  register:
    "Checks the chosen version's tools and MCP connection, then makes it available for new Runs. Choosing the saved draft publishes it in Dify first if it changed.",
  reregister:
    "Switches new Runs to the chosen version. Runs already accepted keep the version they started with.",
  enable:
    "Registers the chosen version again, so new Runs can use this orchestrator.",
  disable:
    "Stops new Runs from using this orchestrator. The registration, the Dify app and Run history are kept, and Enable turns it back on.",
  unregister:
    "Removes this orchestrator from this application. The Dify app and Run history are kept, and you can register it again.",
  deleteRegistration:
    "The Dify app no longer exists, so this removes only this application's record. Run history is kept.",
  workflowVersion:
    "The Dify workflow version that new Runs will use. Copies can only use published versions.",
};
// Personas page help, one sentence each.
export const personaHelp = {
  name: "Shown to users when they choose who answers workflow questions.",
  description: "Shown under the name when users choose a persona.",
  instructions:
    "Sent to the model with every answer, after the shared instructions, to set this persona's role.",
  enabled:
    "Users can choose the persona for new Runs only when it is enabled, not archived, and persona completion is ready.",
  archived:
    "Hides the persona from new Runs even if enabled. Its saved versions and past Runs are kept.",
  maxCalls:
    "Most questions this persona answers in one attempt. Credits for that many answers are reserved at start; after the limit, the user answers.",
  reason: "Saved with the change in the audit log.",
  completionEnabled:
    "Turns automatic persona answers on for every persona. Ready also needs a model ID and the server's completion connection.",
  model:
    "The model name sent to the completion provider, exactly as it expects it.",
  temperature:
    "Randomness of answers, from 0 to 2. Leave empty to use the provider's default.",
  maxOutputTokens: "The longest answer the model may write, in tokens.",
  tokenParameter:
    "The request field that carries the token limit. Newer OpenAI-style APIs use max_completion_tokens; older ones use max_tokens.",
  sharedInstructions:
    "Sent to the model first for every persona answer. Reset to default restores the built-in text.",
  connection:
    "The provider URL and key come from server environment variables, not from this page.",
};
// AI operations page help, one sentence each.
export const aiOperationsHelp = {
  summary:
    "Active executions are queued, running, paused or unconfirmed jobs; oldest is the age of the oldest one in seconds. Need review counts jobs an administrator must resolve.",
  acceptRule:
    "Accept is offered only when the job saved a successful result with usage that prices its charge. Otherwise release the credits.",
  providerExecution:
    "The provider's own ID for this execution, for finding it in the provider's logs. Unknown if the provider never confirmed it.",
  reason:
    "Saved with your decision in the audit log. Record the evidence you checked.",
  accept:
    "Attaches the saved result, charges the calculated amount from the user's reserved credits and closes the review.",
  release:
    "Returns the reserved credits and lets the user try again. Provider work that is still running is not stopped.",
};
export const formatAdminNumber = new Intl.NumberFormat("en").format;

// Commerce page (/admin/commerce): labels for the generated catalog and provider
// forms, keyed by property name. Names shared by several forms get a label true for all.
const commerceFields: Record<string, string> = {
  kind: "Kind",
  terms: "Terms",
  identity: "Catalog identity",
  id: "ID",
  revision: "Revision",
  schemaVersion: "Schema version",
  label: "Offer name",
  credits: "Credits",
  price: "Price",
  amountMinor: "Amount (minor units)",
  currency: "Currency (ISO 4217)",
  channel: "Store",
  channels: "Stores",
  billing: "Billing",
  interval: "Billing interval",
  creditExpiryDays: "Credit expiry (days)",
  provider: "Store identifiers",
  productId: "Store product ID",
  priceId: "Store price ID",
  offerId: "Google Play offer ID",
  allowances: "Revision allowances",
  category: "Revision category",
  unit: "Counted per",
  included: "Included revisions",
  extraCredits: "Credits per extra revision",
  entitlementDays: "Entitlement (days)",
  code: "Promotion code",
  startsAt: "Starts at (UTC)",
  endsAt: "Ends at (UTC)",
  offerIds: "Offer IDs",
  maxRedemptions: "Maximum redemptions",
  maxPerAccount: "Maximum redemptions per account",
  benefit: "Benefit",
  providerPromotionId: "Stripe promotion code ID",
  duration: "Duration",
  count: "Number of payments",
  stacking: "Stacking",
  eligibility: "Eligibility",
  accountIds: "Eligible account UIDs",
  firstPurchaseOnly: "First purchase only",
  name: "Stripe product name",
  lookupKey: "Stripe price lookup key",
  monthly: "Monthly recurring",
  percentOff: "Percent off",
  months: "Duration (months)",
  couponId: "Stripe coupon ID",
  expiresAt: "Expires at (Unix seconds)",
  packageName: "Android package name",
  productType: "Google Play product type",
  regionsVersion: "Google Play regions version",
  listings: "Store listings",
  plans: "Plans",
  basePlanId: "Google Play base plan ID",
};
// Words kept in capitals inside generated labels.
const acronyms: Record<string, string> = {
  id: "ID",
  ids: "IDs",
  uid: "UID",
  uids: "UIDs",
  url: "URL",
  urls: "URLs",
  api: "API",
  ai: "AI",
  mcp: "MCP",
  iso: "ISO",
  utc: "UTC",
  json: "JSON",
};
/** Sentence-case label from a code name, e.g. "executionProfileId" → "Execution profile ID". */
export function codeNameLabel(name: string) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (Object.hasOwn(acronyms, lower)) return acronyms[lower];
      if (word.length > 1 && word === word.toUpperCase()) return word;
      return index === 0 ? lower[0].toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}
// Names whose meaning depends on the object holding them, keyed "parent.name".
// The catalog's terms.productType is the registered product, not Google Play's.
const commerceContextFields: Record<string, string> = {
  "terms.productType": "Product type",
  "terms.productSchemaVersion": "Product schema version",
};
/** Label for a commerce property; `parent` is the name of the object holding it. */
export function commerceFieldLabel(name: string, parent?: string) {
  const context = `${parent}.${name}`;
  if (parent && Object.hasOwn(commerceContextFields, context))
    return commerceContextFields[context];
  return Object.hasOwn(commerceFields, name)
    ? commerceFields[name]
    : codeNameLabel(name);
}
// One sentence per commerce field, each checked against the server code that reads it.
const commerceHelp: Record<string, string> = {
  revision:
    "Draft revision; a save must be exactly one more than the stored revision, and editing a draft fills this in.",
  label: "Offer name shown to buyers as the title of its purchase card.",
  credits:
    "Credits granted per verified payment for purchases, charged when a consumption order starts, or granted as a promotion bonus.",
  amountMinor:
    "Amount in the currency's smallest unit (cents for USD, whole yen for JPY); verified payments must list exactly this amount.",
  currency:
    "Three-letter currency code: uppercase in catalog terms, lowercase for Stripe prices.",
  channel: "Store that sells this offer: Stripe or Google Play.",
  channels: "Stores whose checkouts may use this promotion.",
  creditExpiryDays:
    "Days after payment before the granted credits expire; none means they do not expire.",
  productId: "Product ID at the store (Stripe or Google Play).",
  priceId:
    "Stripe price ID for Stripe offers; the base plan or purchase option ID for Google Play offers.",
  offerId:
    "Google Play offer ID; Stripe payments carry none, so Stripe offers leave it empty.",
  allowances:
    "Revisions included with a consumption order, per category; each category may appear once.",
  category: "Name of the revision category a request asks for.",
  unit: "Request counts each revision request once; subject counts each named subject separately.",
  included:
    "Revisions free of charge in this category before extra credits apply.",
  extraCredits:
    "Credits charged for each revision beyond the included ones; none means no more revisions can be bought.",
  entitlementDays:
    "Sets the order's expiry this many days after it starts; none means it does not expire.",
  code: "Code a buyer enters to apply the promotion.",
  startsAt: "The promotion cannot be applied before this time.",
  endsAt:
    "The promotion cannot be applied from this time; a reservation also lapses by then.",
  offerIds: "Purchase offer catalog IDs this promotion applies to.",
  maxRedemptions:
    "Most times the code can be redeemed in total across all accounts.",
  maxPerAccount:
    "Most redemptions per account; must not exceed the total maximum.",
  providerPromotionId:
    "Stripe promotion code applied to the checkout as its discount.",
  count:
    "Number of payments, starting with the first, that the promotion covers.",
  accountIds: "Only these account UIDs may redeem; none means any account may.",
  firstPurchaseOnly:
    "When on, only an account's first verified purchase may use the promotion.",
  name: "Product name created at Stripe and checked on readback.",
  lookupKey:
    "Stripe lookup key for the price; readback finds the price by this key.",
  monthly:
    "When on, the Stripe price recurs every month; otherwise it is one-time.",
  percentOff: "Stripe coupon discount, from above 0 up to 100 percent.",
  months:
    "Months a repeating coupon lasts; required for repeating and empty otherwise.",
  couponId: "Existing Stripe coupon this promotion code applies.",
  expiresAt:
    "Time the Stripe promotion code stops working, in Unix seconds; the date is shown below.",
  packageName: "Android application ID of the app in Google Play.",
  productType:
    "Subscriptions write base plans; one-time products write purchase options.",
  regionsVersion: "Google Play regions version sent with the product update.",
  basePlanId: "Base plan ID of the Google Play subscription.",
};
export function commerceFieldHelp(name: string, parent?: string) {
  // A context-specific name does not take the shared name's help.
  if (parent && Object.hasOwn(commerceContextFields, `${parent}.${name}`))
    return undefined;
  return Object.hasOwn(commerceHelp, name) ? commerceHelp[name] : undefined;
}
// Real ISO 4217 codes known to this runtime.
const isoCurrencies = new Set(Intl.supportedValuesOf("currency"));
// Stripe's minor units differ from ISO decimals for these (Stripe currency docs,
// "special cases"), so a converted amount would mislead.
const stripeSpecialCurrencies = new Set(["ISK", "UGX"]);
/** Major-unit text for a stored minor-unit amount, using the currency's own decimals. */
export function formatMinorUnits(amountMinor: unknown, currency: unknown) {
  const code = typeof currency === "string" ? currency.toUpperCase() : "";
  if (
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    !isoCurrencies.has(code) ||
    stripeSpecialCurrencies.has(code)
  )
    return undefined;
  const format = new Intl.NumberFormat("en", {
    style: "currency",
    currency: code,
    currencyDisplay: "code",
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(amountMinor / 10 ** digits);
}
/** ISO time for a Unix timestamp in seconds, or undefined when it is not one. */
export function unixSecondsToIso(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
