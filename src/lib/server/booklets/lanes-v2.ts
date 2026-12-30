import "server-only";

/**
 * K12: the Manager's picture lanes. `child-<service>` runs a step alone; the node
 * `child-<service>-<lane>` is one of several that run side by side, each with its own work
 * row, which names its lane because Dify's start and failure events name only a node.
 */
export function laneOf(nodeId: string): { node: string; lane: number | null } {
  const found = /^(child-(?:image-executor|quality-reviewer))-([1-5])$/.exec(
    nodeId,
  );
  return found
    ? { node: found[1], lane: Number(found[2]) }
    : { node: nodeId, lane: null };
}

/** The work rows a node's event can be about: those dispatched to its own lane. */
export const laneRows = (nodeId: string) => ({
  lane: laneOf(nodeId).lane ?? { $exists: false },
});
