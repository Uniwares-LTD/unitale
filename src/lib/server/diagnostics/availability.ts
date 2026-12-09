import "server-only";
import { parseDiagnosticsConfig } from "../../config/diagnostics";

export function diagnosticsConfig() {
  try {
    return parseDiagnosticsConfig(process.env);
  } catch {
    // An invalid enablement value keeps diagnostics disabled.
    return { enabled: false } as const;
  }
}
/** Page-safe summary for the application settings card. */
export function diagnosticsAvailability() {
  return { enabled: diagnosticsConfig().enabled };
}
