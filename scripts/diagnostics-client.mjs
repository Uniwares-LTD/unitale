// Calls the diagnostics API with the access details saved from the admin card.
// The credential never enters command arguments or output.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { name } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const usage = `Usage: npm run diagnostics -- <capability> ['<JSON payload>'] [--env <name>] [--access-file <path>]

Reads the access details copied from Administration > Diagnostic access from
~/.config/${name}/<env>/diagnostic-access.txt (env defaults to staging).
Example: npm run diagnostics -- reports.search '{"kind":"runtime"}'`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      env: { type: "string", default: "staging" },
      "access-file": { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });
} catch (error) {
  console.error(`${error.message}

${usage}`);
  process.exit(2);
}
const { values, positionals } = parsed;
const [capability, rawPayload = "{}", extra] = positionals;
if (values.help || !capability || extra !== undefined) {
  console.error(usage);
  process.exit(values.help ? 0 : 2);
}
if (!/^[a-z0-9-]+$/.test(values.env)) throw new Error("Invalid --env.");
let payload;
try {
  payload = JSON.parse(rawPayload);
} catch {
  throw new Error("The payload must be a JSON object.");
}
if (!payload || typeof payload !== "object" || Array.isArray(payload))
  throw new Error("The payload must be a JSON object.");

const file =
  values["access-file"] ??
  join(homedir(), ".config", name, values.env, "diagnostic-access.txt");
let details;
try {
  if (process.platform !== "win32" && ((await stat(file)).mode & 0o077) !== 0)
    throw new Error(
      `${file} must not be readable by group or others (chmod 600).`,
    );
  details = (await readFile(file, "utf8")).trim();
} catch (error) {
  if (error.code === "ENOENT")
    throw new Error(
      `No access details at ${file}. Create a grant in Administration > Diagnostic access and save the copied string there.`,
    );
  throw error;
}
const match =
  /^Diagnostic endpoint: (\S+) \| Authorization: (Bearer [A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})$/.exec(
    details,
  );
if (!match)
  throw new Error(
    "Invalid diagnostic access details. Copy the complete string from the popup.",
  );
const endpoint = new URL(match[1]);
if (
  endpoint.pathname !== "/api/diagnostics" ||
  endpoint.search ||
  endpoint.hash ||
  endpoint.username ||
  endpoint.password
)
  throw new Error("Invalid diagnostic endpoint.");
const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
if (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))
  throw new Error("Use HTTPS except for a local development origin.");

const response = await fetch(endpoint, {
  method: "POST",
  headers: { authorization: match[2], "content-type": "application/json" },
  body: JSON.stringify({ capability, payload }),
  signal: AbortSignal.timeout(20000),
});
const text = await response.text();
try {
  console.log(JSON.stringify(JSON.parse(text), null, 2));
} catch {
  console.log(text.slice(0, 2000));
}
if (!response.ok) process.exitCode = 1;
