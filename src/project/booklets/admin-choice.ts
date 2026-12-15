// Shared by the Administration booklet setting cards (English/LTR by design).

/** A radio card: one choice of a setting, with its focus, checked and disabled states. */
export const radioCard =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border bg-card p-3 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[[data-state=checked]]:border-primary";

/** A recorded time as "YYYY-MM-DD HH:MM" (UTC, as stored), or a dash. */
export const recordedTime = (at: string | null | undefined) =>
  at?.replace("T", " ").slice(0, 16) ?? "—";
