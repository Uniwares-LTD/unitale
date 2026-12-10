export type DiagnosticsConfig =
  { enabled: false } | { enabled: true; environment: string };

/**
 * Diagnostics is opt-in per environment, production included, and off unless
 * DIAGNOSTICS_ENABLED is "true". It needs only MongoDB.
 */
export function parseDiagnosticsConfig(
  env: Record<string, string | undefined>,
): DiagnosticsConfig {
  const value = env.DIAGNOSTICS_ENABLED;
  if (value === undefined || value === "" || value === "false")
    return { enabled: false };
  if (value !== "true") throw new Error("Invalid diagnostics enablement.");
  return { enabled: true, environment: env.APP_ENV ?? "local" };
}
