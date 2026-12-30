/* eslint-disable @typescript-eslint/no-explicit-any */
type Graph = { nodes: any[]; edges: any[] };

/**
 * K12: the Manager's graph with five picture lanes. The published Manager has none yet, so
 * the app's side is tested with lanes made from its own nodes. Each lane reads its own
 * step, names its files and runs that step's specialist; all lanes meet in `store-lanes`.
 */
export function withPictureLanes(manager: Graph): Graph {
  const graph = structuredClone(manager);
  const get = (id: string) => graph.nodes.find((node) => node.id === id)!;
  const add = (from: string, id: string, change: (data: any) => void) => {
    const node = structuredClone(get(from));
    node.id = node.data.title = id;
    change(node.data);
    graph.nodes.push(node);
  };
  const edge = (source: string, sourceHandle: string, target: string) => {
    const like = graph.edges.find((e) => e.source === "route")!;
    const id = [source, sourceHandle, target].join("-");
    graph.edges.push({ ...like, id, source, sourceHandle, target });
  };
  const services = ["image-executor", "quality-reviewer"];
  const loop = get("actions").data;
  loop.loop_variables.find((v: any) => v.label === "carry").value =
    '{"lanes":5}';
  loop.loop_count = 61;
  const branch = (next: string) =>
    get("route").data.cases.push({
      case_id: next,
      logical_operator: "and",
      conditions: [
        {
          id: next,
          variable_selector: ["exchange", "next"],
          varType: "string",
          comparison_operator: "is",
          value: next,
        },
      ],
    });
  branch("again");
  edge("route", "again", "store-child");
  add("store-child", "store-lanes", () => {});
  for (let n = 1; n <= 5; n++) {
    const [lane, bind, pick] = ["lane-", "bind-", "pick-"].map((id) => id + n);
    add("exchange", lane, (data) => {
      data.error_strategy = "fail-branch";
      data.tool_parameters = {
        request: { type: "mixed", value: `{"lane":${n}}` },
        runContext: data.tool_parameters.runContext,
      };
    });
    add("bind", bind, (data) => {
      for (const v of data.variables) v.value_selector[0] = lane;
    });
    add("route-child", pick, (data) => {
      data.cases = structuredClone(
        get("route").data.cases.filter((c: any) =>
          services.some((service) => c.case_id === "child-" + service),
        ),
      );
      for (const c of data.cases)
        for (const condition of c.conditions)
          condition.variable_selector[0] = lane;
    });
    edge(lane, "source", bind);
    edge(lane, "fail-branch", "store-lanes");
    edge(bind, "source", pick);
    edge(pick, "false", "store-lanes");
    for (const service of services) {
      const child = `child-${service}-${n}`;
      add("child-" + service, child, (data) => {
        data.tool_parameters.request.value = [bind, "request"];
        data.tool_parameters.references.value = [lane, "files"];
      });
      edge(pick, "child-" + service, child);
      edge(child, "source", "store-lanes");
      edge(child, "fail-branch", "store-lanes");
    }
    branch("lanes-" + n);
    for (let own = 1; own <= n; own++)
      edge("route", "lanes-" + n, "lane-" + own);
  }
  return graph;
}
