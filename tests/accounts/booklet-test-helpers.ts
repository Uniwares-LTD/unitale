// Helpers shared by the account suites (not a test file: the *.test.ts glob skips it).
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { parse as parseYaml } from "yaml";
import { runCode } from "../booklet-compat/guard-compare";

const packageDir = "docs/features/booklet-generation/workflow-package/";

/** The SHA-256 of `value`, in hex. */
export const sha = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

/** A UUID derived from `value`, so each job has its own Run. */
export const uuidOf = (value: string) => {
  const h = sha(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** A specialist's result, as its `pack` code node returns it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function pack(role: string, request: string, response: unknown): any {
  const graph = parseYaml(
    readFileSync(packageDir + role + "/workflow.yaml", "utf8"),
  ).workflow.graph;
  return JSON.parse(
    runCode(
      graph.nodes.find((node: { id: string }) => node.id === "pack").data.code,
      { request, response },
      30000,
    ).result,
  );
}

/** The Manager graph with its children configured, and the policy suite for it. */
export function suiteFixture(managerWorkflowId: string = randomUUID()) {
  const exported = parseYaml(
    readFileSync(packageDir + "manager/workflow.yaml", "utf8"),
  );
  const graph = exported.workflow.graph as {
    nodes: { id: string; data: Record<string, unknown> }[];
  };
  // A picture lane (K12) runs the same specialist as the step alone.
  const lane = /^(child-.+)-[1-5]$/;
  for (const node of graph.nodes) {
    const own = lane.exec(node.id);
    if (own) node.data.provider_id = "configured-" + own[1];
  }
  const children = Object.fromEntries(
    graph.nodes
      .filter(
        (node) =>
          node.id.startsWith("child-") &&
          !lane.test(node.id) &&
          node.data.provider_type === "workflow",
      )
      .map((node) => {
        node.data.provider_id = "configured-" + node.id;
        return [
          node.id.slice(6),
          {
            appId: randomUUID(),
            workflowId: randomUUID(),
            providerId: node.data.provider_id,
            toolName: node.data.tool_name,
          },
        ];
      }),
  );
  const manifest = JSON.parse(
    readFileSync(packageDir + "manifest.json", "utf8"),
  );
  return {
    suite: {
      managerWorkflowId,
      children,
      providerPackages: manifest.requiredPlugins.map(
        (plugin: { installedPackageIdentifier: string }) =>
          plugin.installedPackageIdentifier,
      ) as string[],
    },
    graph,
    workflowId: managerWorkflowId,
  };
}

/** Stops an in-memory replica set within `limitMs`. Its mongod processes can
 * ignore the stop signal on Windows, and a slow disk then holds the suite open
 * long after its tests passed (#64 F7). After the limit they are killed. */
export async function stopReplSet(mongo: MongoMemoryReplSet, limitMs = 20_000) {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), limitMs);
    timer.unref();
  });
  const stopped = mongo.stop({ doCleanup: true, force: true });
  const outcome = await Promise.race([stopped.then(() => "stopped"), timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    for (const server of mongo.servers)
      server.instanceInfo?.instance.mongodProcess?.kill("SIGKILL");
    console.warn(`mongod did not stop within ${limitMs} ms; killed it.`);
  }
  stopped.catch(() => undefined);
}
