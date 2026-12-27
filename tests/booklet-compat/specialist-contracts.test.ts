/* eslint-disable @typescript-eslint/no-explicit-any -- Parsed Dify DSL and mutable JSON fixtures do not duplicate schemas as TypeScript contracts. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
  bookletAssessmentV2Schema,
  bookletContentV2Schema,
} from "../../src/project/booklets/contracts-v2";

// A specialist model can only meet a rule it was told (#64: staging child run
// c0296478 failed "Operation content incomplete" on an outline `summary` that no
// prompt named). These tests tie each prompt to the rules its own packing step
// and the application's content schema enforce.
const root = resolve("docs/features/booklet-generation/workflow-package");
const specialists = {
  "story-planner": "create",
  manuscript: "create",
  "art-director": "create",
  "page-composer": "create",
  "quality-reviewer": "assess",
} as const;
type Role = keyof typeof specialists;
const roles = Object.keys(specialists) as Role[];
const apps = Object.fromEntries(
  roles.map((role) => [
    role,
    parse(readFileSync(resolve(root, role, "workflow.yaml"), "utf8")),
  ]),
);
const node = (role: Role, id: string) =>
  apps[role].workflow.graph.nodes.find((n: any) => n.id === id).data;
const prompt = (role: Role) =>
  node(role, specialists[role]).prompt_template[0].text as string;
const table = (role: Role, name: string): Record<string, string[]> =>
  JSON.parse(
    (node(role, "pack").code as string).match(
      new RegExp(`^${name} = (\\{.*\\})$`, "m"),
    )![1],
  );
const python =
  process.env.BOOKLET_PYTHON ??
  (existsSync("output/tooling/python312/python.exe")
    ? resolve("output/tooling/python312/python.exe")
    : "python3");
function run(role: Role, id: string, args: Record<string, unknown>) {
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(compile(v['code'],'<actual-dsl-code>','exec'),s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({ code: node(role, id).code, args }),
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}
function request(service: Role, operation: string, more: object = {}): any {
  return {
    contractVersion: 2,
    invocationId: "invocation-1",
    callId: "call-1",
    service,
    operation,
    intent: "create",
    items: [{ itemId: "item-1", targetId: "book", input: {} }],
    sources: [],
    references: [],
    constraints: {},
    ...more,
  };
}
const source = (artifactId: string, content: object) => ({
  artifactId,
  revisionId: artifactId + "-r1",
  contentHash: "a".repeat(64),
  content,
});
/** The model returns content as one JSON string, as the strict output schema requires. */
const item = (
  proposals: { kind: string; subjectId: string; content: object }[],
) => ({
  items: [
    {
      itemId: "item-1",
      status: "succeeded",
      proposals: proposals.map((p) => ({
        ...p,
        content: JSON.stringify(p.content),
      })),
      limitations: [],
    },
  ],
});
const pack = (role: Role, r: unknown, response: unknown) =>
  JSON.parse(
    run(role, "pack", { request: JSON.stringify(r), response }).result,
  );
function broken(role: Role, r: unknown, response: unknown) {
  const result = pack(role, r, response);
  const failed = result.items.find((i: any) => i.status === "failed");
  assert.ok(failed, "expected a failed item");
  assert.deepEqual(failed.proposals, []);
  assert.equal(failed.limitations.length, 1);
  assert.match(failed.limitations[0], /^contract: /);
  assert.equal(result.status, "failed");
  return failed.limitations[0] as string;
}

const description = (subjectKind: string) => ({
  name: "Ryan",
  subjectKind,
  description: "A careful five-year-old.",
  establishedFacts: [
    "Wears a yellow coat.",
    { statement: "Is five.", source: "brief" },
  ],
  continuityConstraints: [],
});
const manuscript = {
  kind: "manuscript",
  units: [
    {
      id: "unit-1",
      action: "Ryan waves.",
      subjects: ["char-ryan"],
      texts: [
        { id: "text-1", kind: "title", text: "A Brave Little Hello" },
        {
          id: "text-2",
          kind: "dialogue",
          text: "Hello!",
          speaker: "char-ryan",
        },
      ],
    },
  ],
};
const canvas = { width: 1024, height: 1536 };
const panel = (
  id: string,
  textId: string,
  text: string,
  more: object = {},
) => ({
  id,
  noText: false,
  lettering: [{ textId, start: 0, end: [...text].length, text, ...more }],
});
const layout = {
  kind: "book-layout",
  canvas,
  direction: "ltr",
  pages: [
    {
      id: "page-cover",
      role: "cover",
      panels: [
        panel("panel-1", "text-1", "A Brave Little Hello", { kind: "title" }),
      ],
    },
    {
      id: "page-1",
      role: "story",
      panels: [
        panel("panel-1", "text-2", "Hello!", {
          kind: "dialogue",
          speaker: "char-ryan",
        }),
        { id: "panel-2", noText: true, lettering: [] },
      ],
    },
  ],
};
const finding = {
  id: "finding-1",
  criterion: "lettering",
  classification: "advisory",
  targetId: "book-concept",
  expected: "Readable",
  observed: "Small",
  evidenceIds: ["book-concept"],
};

/** One realistic good output for every operation. */
const good: {
  role: Role;
  operation: string;
  request?: object;
  files?: object[];
  proposals: { kind: string; subjectId: string; content: any }[];
}[] = [
  {
    role: "story-planner",
    operation: "concept",
    proposals: [
      {
        kind: "concept",
        subjectId: "book",
        content: {
          title: "A Brave Little Hello",
          premise: "Ryan says hello on his first day.",
          audience: "Ryan, age 5; read aloud",
          tone: "Warm",
          constraints: ["English"],
        },
      },
    ],
  },
  {
    role: "story-planner",
    operation: "outline",
    proposals: [
      {
        kind: "outline",
        subjectId: "book",
        content: {
          summary: "Ryan arrives nervous, says hello and makes a friend.",
          beats: [
            {
              id: "beat-1",
              action: "Ryan arrives.",
              subjects: ["Ryan"],
              emotionalProgression: "Nervous",
            },
            {
              id: "beat-2",
              action: "Ryan says hello.",
              subjects: ["Ryan"],
              emotionalProgression: "Brave",
            },
          ],
        },
      },
    ],
  },
  ...(["cast", "locations"] as const).map((operation) => ({
    role: "story-planner" as const,
    operation,
    request: { constraints: { maxCharacters: 2, maxLocations: 2 } },
    proposals: [
      {
        kind: "description",
        subjectId: "subject-1",
        content: description(operation === "cast" ? "character" : "location"),
      },
      {
        kind: "roster",
        subjectId: "book",
        content: { subjectIds: ["subject-1"] },
      },
    ],
  })),
  {
    role: "manuscript",
    operation: "write",
    proposals: [{ kind: "manuscript", subjectId: "book", content: manuscript }],
  },
  ...(["reconcile_characters", "reconcile_locations"] as const).map(
    (operation) => ({
      role: "manuscript" as const,
      operation,
      proposals: [
        {
          kind: "description",
          subjectId: "subject-1",
          content: description(
            operation === "reconcile_characters" ? "character" : "location",
          ),
        },
      ],
    }),
  ),
  {
    role: "art-director",
    operation: "style",
    proposals: [
      {
        kind: "style",
        subjectId: "book",
        content: {
          direction: "Soft watercolour.",
          letteringDirection: "Large rounded lettering.",
          exclusions: ["No photo-realism"],
          palette: { primary: "warm yellow" },
        },
      },
    ],
  },
  ...(["sample_spec", "character_spec", "location_spec"] as const).map(
    (operation) => ({
      role: "art-director" as const,
      operation,
      request: {
        items: [
          {
            itemId: "item-1",
            targetId: "subject-1",
            input: { descriptionRevisionId: "desc-r1" },
          },
        ],
        sources: [
          source("desc", { kind: "description", ...description("character") }),
        ],
      },
      proposals: [
        {
          kind: "image-spec",
          subjectId: "subject-1",
          content: {
            purpose: "Reference sheet.",
            requiredFeatures: [
              "Wears a yellow coat.",
              { statement: "Is five.", source: "brief" },
              "Blue shoes.",
            ],
            style: { direction: "Soft watercolour." },
          },
        },
      ],
    }),
  ),
  {
    role: "page-composer",
    operation: "paginate",
    request: {
      constraints: {
        canvas,
        direction: "ltr",
        storyPages: 1,
        includeCover: true,
        maxPanelsPerPage: 2,
      },
      sources: [source("book-manuscript", manuscript)],
      items: [
        {
          itemId: "item-1",
          targetId: "book",
          input: {
            pages: [
              { id: "page-1", role: "story" },
              { id: "page-cover", role: "cover" },
            ],
          },
        },
      ],
    },
    proposals: [{ kind: "book-layout", subjectId: "book", content: layout }],
  },
  {
    role: "page-composer",
    operation: "compose",
    request: {
      sources: [source("book-layout", layout)],
      items: [{ itemId: "item-1", input: { pageIds: ["page-1"] } }],
    },
    proposals: [
      {
        kind: "page-spec",
        subjectId: "page-1",
        content: {
          pageId: "page-1",
          composition: "Ryan waves across the playground.",
          panels: layout.pages[1].panels.map((p) => ({
            ...p,
            action: "A small wave.",
          })),
        },
      },
    ],
  },
  ...(
    [
      "text",
      "specification",
      "image_request",
      "image",
      "whole_book",
      "correction",
    ] as const
  ).map((operation) => {
    // Visual modes inspect an attached original; the others have no references.
    const visual = operation === "image" || operation === "whole_book";
    const referencePositions = visual ? [0] : [];
    return {
      role: "quality-reviewer" as const,
      operation,
      files: visual ? [{ id: "file-1" }] : [],
      request: {
        references: visual
          ? [
              {
                assetId: "asset-1",
                sha256: "c".repeat(64),
                nativeFileId: "file-1",
                bytes: 10,
              },
            ]
          : [],
        items: [
          {
            itemId: "item-1",
            input: {
              targetIds: ["book-concept"],
              targetHash: "b".repeat(64),
              referencePositions,
              ...(operation === "image_request"
                ? { prepared: { requestHash: "b".repeat(64) } }
                : {}),
              ...(operation === "whole_book" ? { pageIds: ["page-1"] } : {}),
              ...(operation === "correction"
                ? { before: "r1", after: "r2", findings: [finding] }
                : {}),
            },
          },
        ],
      },
      proposals: [
        {
          kind: "assessment",
          subjectId: "book-concept",
          content: {
            coverage: { targetIds: ["book-concept"], referencePositions },
            findings: [finding],
            disposition: "pass",
            limitations: [],
          },
        },
      ],
    };
  }),
];
const sent = (c: (typeof good)[number]) => ({
  ...request(c.role, c.operation, c.request),
});

test("every specialist prompt names the kinds and fields its packing step requires", () => {
  const covered = new Set<string>();
  for (const role of roles) {
    const text = prompt(role);
    const kinds = table(role, "KINDS");
    const fields = table(role, "FIELDS");
    // The validate node's operation list and the pack table describe the same service.
    const operations = JSON.parse(
      (node(role, "validate").code as string).match(
        /^OPERATIONS = (\[.*\])$/m,
      )![1],
    );
    assert.deepEqual(Object.keys(kinds).sort(), [...operations].sort(), role);
    for (const [operation, allowed] of Object.entries(kinds)) {
      assert.ok(text.includes(operation), `${role}: prompt names ${operation}`);
      for (const kind of allowed) {
        assert.ok(
          text.includes(`"${kind}"`),
          `${role}: prompt states kind "${kind}"`,
        );
        for (const field of fields[kind])
          assert.ok(
            new RegExp(`\\b${field}\\b`).test(text),
            `${role}: prompt names ${kind}.${field}`,
          );
        covered.add(kind);
      }
    }
    assert.deepEqual(
      Object.keys(fields).sort(),
      [...new Set(Object.values(kinds).flat())].sort(),
      role,
    );
  }
  // Every text kind the application can save has a specialist that is told about it.
  for (const kind of [
    "concept",
    "outline",
    "description",
    "roster",
    "manuscript",
    "style",
    "image-spec",
    "book-layout",
    "page-spec",
  ])
    assert.ok(covered.has(kind), kind);
});

test("prompts state the value lists, id rule and shared wording the checks rely on", () => {
  const preamble = prompt("story-planner").split("\n").slice(0, 9).join("\n");
  const shared = prompt("story-planner")
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("Output contract") ||
        line.startsWith("Return items") ||
        line.startsWith("Each proposal has") ||
        line.startsWith("Every id you author") ||
        line.startsWith("Omit an optional field"),
    );
  assert.equal(shared.length, 5);
  for (const role of roles) {
    const text = prompt(role);
    assert.equal(text.split("\n").slice(0, 9).join("\n"), preamble, role);
    assert.match(text, /1-128 letters, digits, "_", "\.", ":" or "-"/, role);
    assert.match(text, /returned as failed/, role);
    assert.match(text, /Omit an optional field instead of writing null/, role);
    if (role !== "quality-reviewer")
      for (const line of shared)
        assert.ok(text.includes(line), `${role}: ${line.slice(0, 40)}`);
    // Names of fields no check reads must not come back (they were dead table entries).
    assert.doesNotMatch(
      node(role, "pack").code,
      /"cast":\["characters"|"reconcile_characters":\["characters"\]/,
    );
  }
  for (const kind of [
    "narration",
    "dialogue",
    "sound-effect",
    "in-scene",
    "title",
    "credit",
  ])
    assert.ok(prompt("manuscript").includes(`"${kind}"`), kind);
  for (const word of [
    '"character"',
    '"location"',
    "establishedFacts",
    "{statement, source}",
  ]) {
    assert.ok(prompt("story-planner").includes(word), word);
    assert.ok(prompt("manuscript").includes(word), word);
  }
  for (const word of [
    "textId",
    "start",
    "end",
    "noText",
    '"cover"',
    '"story"',
    "constraints.canvas",
    "constraints.direction",
    "item.input.pageIds",
  ])
    assert.ok(prompt("page-composer").includes(word), word);
  for (const word of [
    '"pass"',
    '"repair"',
    '"inconclusive"',
    '"blocked"',
    '"confirmed"',
    '"advisory"',
    '"uncertain"',
    "evidenceIds",
    "always status succeeded",
  ])
    assert.ok(prompt("quality-reviewer").includes(word), word);
  assert.ok(prompt("art-director").includes("descriptionRevisionId"));
});

test("a realistic output for every operation passes packing and the application's content schema", () => {
  const seen = new Set<string>();
  for (const c of good) {
    const r = sent(c);
    assert.doesNotThrow(
      () =>
        run(c.role, "validate", {
          request: JSON.stringify(r),
          references: c.files ?? [],
          execution_ready: "true",
        }),
      `${c.role} ${c.operation} validate`,
    );
    const result = pack(c.role, r, item(c.proposals));
    assert.equal(
      result.status,
      "succeeded",
      `${c.role} ${c.operation}: ${JSON.stringify(result.items[0].limitations)}`,
    );
    assert.equal(result.items[0].proposals.length, c.proposals.length);
    for (const proposal of result.items[0].proposals) {
      const schema =
        c.role === "quality-reviewer"
          ? bookletAssessmentV2Schema
          : bookletContentV2Schema;
      const parsed = schema.safeParse(proposal.content);
      assert.ok(
        parsed.success,
        `${c.role} ${c.operation}: ${JSON.stringify(parsed.error?.issues)}`,
      );
      if (c.role !== "quality-reviewer")
        assert.equal(proposal.content.kind, proposal.kind);
    }
    seen.add(`${c.role}:${c.operation}`);
  }
  for (const role of roles)
    for (const operation of Object.keys(table(role, "KINDS")))
      assert.ok(
        seen.has(`${role}:${operation}`),
        `no good case for ${role} ${operation}`,
      );
});

test("the staging outline without a summary comes back as a failed item, not an exception", () => {
  // The story planner's actual output in staging child run c0296478 (2026-12-09).
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [
          {
            kind: "outline",
            subjectId: "book",
            content: JSON.stringify({
              title: "A Brave Little Hello",
              beats: [
                {
                  id: "beat-1",
                  action: "Ryan arrives at his new school.",
                  subjects: ["Ryan"],
                  emotionalProgression: "Nervous and unsure",
                },
              ],
              constraints: ["English"],
            }),
          },
        ],
        limitations: [],
      },
    ],
  };
  assert.match(
    broken("story-planner", request("story-planner", "outline"), response),
    /outline content is missing summary/,
  );
});

test("model defects fail only their own item and name the broken rule", () => {
  const two = request("story-planner", "concept");
  two.items.push({ itemId: "item-2", targetId: "book", input: {} });
  const concept = good[0].proposals[0];
  const mixed = {
    items: [
      { ...item([concept]).items[0] },
      {
        ...item([
          { ...concept, content: { ...concept.content, audience: { age: 5 } } },
        ]).items[0],
        itemId: "item-2",
      },
    ],
  };
  const packed = pack("story-planner", two, mixed);
  assert.equal(packed.status, "partial");
  assert.equal(packed.items[0].status, "succeeded");
  assert.match(
    packed.items[1].limitations[0],
    /^contract: concept\.audience must be a string/,
  );

  const cases: [
    Role,
    any,
    { kind: string; subjectId: string; content: any }[],
    RegExp,
  ][] = [
    [
      "story-planner",
      request("story-planner", "concept"),
      [{ ...concept, content: { ...concept.content, audience: { age: 5 } } }],
      /concept\.audience must be a string/,
    ],
    [
      "story-planner",
      request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
      [
        {
          kind: "description",
          subjectId: "the cast",
          content: description("character"),
        },
      ],
      /subjectId/,
    ],
    [
      "story-planner",
      request("story-planner", "outline"),
      [
        {
          kind: "outline",
          subjectId: "book",
          content: { summary: "s", beats: [{ id: 1 }] },
        },
      ],
      /every beat needs a valid string id/,
    ],
    [
      "story-planner",
      request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
      [
        {
          kind: "description",
          subjectId: "c",
          content: description("location"),
        },
        { kind: "roster", subjectId: "book", content: { subjectIds: ["c"] } },
      ],
      /subjectKind must be character/,
    ],
    [
      "story-planner",
      request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
      [
        {
          kind: "description",
          subjectId: "c",
          content: {
            ...description("character"),
            establishedFacts: [{ fact: "x" }],
          },
        },
        { kind: "roster", subjectId: "book", content: { subjectIds: ["c"] } },
      ],
      /strings or \{statement\} objects/,
    ],
    [
      "story-planner",
      request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
      [
        {
          kind: "description",
          subjectId: "c",
          content: description("character"),
        },
        { kind: "roster", subjectId: "book", content: { subjectIds: [] } },
      ],
      /listed in the roster/,
    ],
    [
      "manuscript",
      request("manuscript", "write"),
      [
        {
          kind: "manuscript",
          subjectId: "book",
          content: {
            units: [
              { id: "u", texts: [{ id: "t", kind: "sfx", text: "Bang" }] },
            ],
          },
        },
      ],
      /text\.kind must be one of/,
    ],
    [
      "manuscript",
      request("manuscript", "write"),
      [
        {
          kind: "manuscript",
          subjectId: "book",
          content: { units: [{ id: "u" }] },
        },
      ],
      /texts array/,
    ],
    [
      "manuscript",
      request("manuscript", "write"),
      [
        {
          kind: "manuscript",
          subjectId: "book",
          content: {
            units: [
              {
                id: "u",
                texts: [
                  {
                    id: "t",
                    kind: "dialogue",
                    text: "Hi",
                    speaker: "Ryan the brave",
                  },
                ],
              },
            ],
          },
        },
      ],
      /speaker must be a subject ID/,
    ],
    [
      "story-planner",
      request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
      [
        {
          kind: "character",
          subjectId: "c",
          content: description("character"),
        },
      ],
      /proposal kind must be description or roster for cast/,
    ],
    [
      "art-director",
      request("art-director", "style"),
      [
        {
          kind: "style",
          subjectId: "book",
          content: {
            direction: { mood: "soft" },
            letteringDirection: "l",
            exclusions: [],
          },
        },
      ],
      /style\.direction must be a string/,
    ],
  ];
  for (const [role, r, proposals, rule] of cases)
    assert.match(broken(role, r, item(proposals)), rule);
  // Truncated or non-JSON content is a model defect too.
  const cut = item([concept]);
  cut.items[0].proposals[0].content = '{"title": "A Brave';
  assert.match(
    broken("story-planner", request("story-planner", "concept"), cut),
    /one JSON object/,
  );
});

test("lossless tolerance: null optional fields are dropped and reviewer identity is supplied", () => {
  const withNull = structuredClone(manuscript);
  (withNull.units[0].texts[0] as any).speaker = null;
  const written = pack(
    "manuscript",
    request("manuscript", "write"),
    item([{ kind: "manuscript", subjectId: "book", content: withNull }]),
  );
  assert.equal(written.status, "succeeded");
  assert.ok(
    !("speaker" in written.items[0].proposals[0].content.units[0].texts[0]),
  );
  assert.ok(
    bookletContentV2Schema.safeParse(written.items[0].proposals[0].content)
      .success,
  );

  const review = good.at(-1)!;
  const reviewed = pack(
    "quality-reviewer",
    sent(review),
    item([
      {
        kind: "text",
        subjectId: "not an id",
        content: {
          ...review.proposals[0].content,
          findings: [{ ...finding, correction: null }],
        },
      },
    ]),
  );
  assert.equal(reviewed.status, "succeeded");
  const proposal = reviewed.items[0].proposals[0];
  assert.equal(proposal.kind, "assessment");
  assert.equal(proposal.subjectId, "book-concept");
  assert.ok(!("correction" in proposal.content.findings[0]));
  assert.ok(!("kind" in proposal.content));
  assert.ok(bookletAssessmentV2Schema.safeParse(proposal.content).success);

  // A needs_input item keeps its explanation; stray proposals are dropped, not trusted.
  const unsure = item([good[0].proposals[0]]);
  unsure.items[0].status = "needs_input";
  unsure.items[0].limitations = ["The brief has no audience."] as never[];
  const packed = pack(
    "story-planner",
    request("story-planner", "concept"),
    unsure,
  );
  assert.equal(packed.status, "needs_input");
  assert.deepEqual(packed.items[0].proposals, []);
  assert.equal(packed.items[0].limitations[0], "The brief has no audience.");
  assert.match(packed.items[0].limitations[1], /^contract: proposals ignored/);
});

test("a wrong item list or a revision outside its target fails items, never the run", () => {
  const r = request("story-planner", "concept");
  const concept = good[0].proposals[0];
  const none = pack("story-planner", r, { items: [] });
  assert.equal(none.status, "failed");
  assert.match(
    none.items[0].limitations[0],
    /^contract: no result was returned/,
  );
  // Not JSON at all is a model defect as well.
  assert.equal(
    JSON.parse(
      run("story-planner", "pack", {
        request: JSON.stringify(r),
        response: "not json",
      }).result,
    ).status,
    "failed",
  );
  const revise = {
    ...request("story-planner", "cast", { constraints: { maxCharacters: 2 } }),
    intent: "revise",
    items: [
      {
        itemId: "item-1",
        targetIds: ["c1"],
        baseline: {},
        feedback: {},
        input: {},
      },
    ],
  };
  assert.match(
    broken(
      "story-planner",
      revise,
      item([
        {
          kind: "description",
          subjectId: "other",
          content: description("character"),
        },
      ]),
    ),
    /Revision escaped target/,
  );
  // The concept's subject is the request's target, so a wrong echo cannot escape it.
  const revised = {
    ...r,
    intent: "revise",
    items: [
      {
        itemId: "item-1",
        targetId: "book",
        baseline: {},
        feedback: {},
        input: {},
      },
    ],
  };
  assert.equal(
    pack("story-planner", revised, item([{ ...concept, subjectId: "other" }]))
      .items[0].proposals[0].subjectId,
    "book",
  );
});

test("items match by itemId when they are the requested set, otherwise by position with a limitation", () => {
  const r = request("story-planner", "concept");
  r.items.push({ itemId: "item-2", targetId: "book", input: {} });
  const concept = good[0].proposals[0];
  const [a, b] = [
    item([concept]).items[0],
    { ...item([concept]).items[0], itemId: "item-2" },
  ];
  // The same set in another order is matched by ID and returned in request order.
  const swapped = pack("story-planner", r, { items: [b, a] });
  assert.deepEqual(
    swapped.items.map((i: any) => i.itemId),
    ["item-1", "item-2"],
  );
  assert.equal(swapped.status, "succeeded");
  assert.deepEqual(
    swapped.items.map((i: any) => i.limitations),
    [[], []],
  );
  // IDs match first; only the leftovers match by position, with a note.
  const c = { ...a, itemId: "item-3" };
  const leftover = pack("story-planner", r, { items: [b, c] });
  assert.deepEqual(
    leftover.items.map((i: any) => i.itemId),
    ["item-1", "item-2"],
  );
  assert.deepEqual(leftover.items[1].limitations, []);
  assert.match(
    leftover.items[0].limitations[0],
    /^contract: matched by position: the returned itemId item-3/,
  );
  // A wrong ID matches by position, and the item says so.
  const misnamed = pack("story-planner", r, {
    items: [{ ...a, itemId: "first" }, b],
  });
  assert.equal(misnamed.status, "succeeded");
  assert.match(
    misnamed.items[0].limitations[0],
    /^contract: matched by position: the returned itemId first/,
  );
  assert.deepEqual(misnamed.items[1].limitations, []);
  // A missing result fails only that item; an extra one is ignored.
  const short = pack("story-planner", r, {
    items: [{ ...a, itemId: "first" }],
  });
  assert.equal(short.status, "partial");
  assert.equal(short.items[1].status, "failed");
  assert.equal(
    pack("story-planner", r, { items: [a, b, { ...b, itemId: "item-3" }] })
      .items.length,
    2,
  );
  // An unknown status fails its item.
  assert.match(
    broken("story-planner", request("story-planner", "concept"), {
      items: [{ ...a, status: "done" }],
    }),
    /item status must be/,
  );
  // A position match keeps its note when the item then fails.
  const bad = item([{ ...concept, content: { ...concept.content, tone: 5 } }])
    .items[0];
  const both = pack("story-planner", request("story-planner", "concept"), {
    items: [{ ...bad, itemId: "x" }],
  });
  assert.equal(both.items[0].limitations.length, 2);
  assert.match(both.items[0].limitations[0], /matched by position/);
});

test("code fills the kind and the subject where the operation allows only one", () => {
  const concept = good[0].proposals[0];
  const r = request("story-planner", "concept");
  const wrong = pack(
    "story-planner",
    r,
    item([
      {
        kind: "story",
        subjectId: "the book",
        content: { ...concept.content, kind: "outline" },
      },
    ]),
  );
  assert.equal(wrong.status, "succeeded");
  assert.deepEqual(
    [wrong.items[0].proposals[0].kind, wrong.items[0].proposals[0].subjectId],
    ["concept", "book"],
  );
  assert.equal(wrong.items[0].proposals[0].content.kind, "concept");
  // Two kinds are possible for cast, and the minted subject IDs stay the model's.
  const cast = good.find((c) => c.operation === "cast")!;
  const castResult = pack(
    "story-planner",
    sent(cast),
    item([
      {
        kind: "description",
        subjectId: "char-new",
        content: description("character"),
      },
      {
        kind: "roster",
        subjectId: "book",
        content: { subjectIds: ["char-new"] },
      },
    ]),
  );
  assert.deepEqual(
    castResult.items[0].proposals.map((p: any) => p.subjectId),
    ["char-new", "book"],
  );
  const style = pack(
    "art-director",
    request("art-director", "style"),
    item([
      {
        kind: "x",
        subjectId: "y",
        content: { direction: "d", letteringDirection: "l", exclusions: [] },
      },
    ]),
  );
  assert.deepEqual(
    [style.items[0].proposals[0].kind, style.items[0].proposals[0].subjectId],
    ["style", "book"],
  );
});

test("the story planner and manuscript drop subjects and speakers a cited roster does not hold", () => {
  const roster = source("roster", {
    kind: "roster",
    subjectIds: ["char-ryan"],
  });
  const places = source("places", { kind: "roster", subjectIds: ["loc-park"] });
  const outline = good[1].proposals[0];
  const packed = pack(
    "story-planner",
    request("story-planner", "outline", { sources: [roster, places] }),
    item([
      {
        ...outline,
        content: {
          ...outline.content,
          beats: [{ id: "beat-1", subjects: ["char-ryan", "Ryan the brave"] }],
        },
      },
    ]),
  );
  assert.equal(packed.status, "succeeded");
  assert.deepEqual(packed.items[0].proposals[0].content.beats[0].subjects, [
    "char-ryan",
  ]);
  assert.match(
    packed.items[0].limitations[0],
    /^contract: unknown beat subjects dropped: Ryan the brave/,
  );
  // Rosters are per kind: with only the cast roster cited, a location subject is kept.
  const partial = pack(
    "story-planner",
    request("story-planner", "outline", { sources: [roster] }),
    item([
      {
        ...outline,
        content: {
          ...outline.content,
          beats: [{ id: "beat-1", subjects: ["char-ryan", "loc-park"] }],
        },
      },
    ]),
  );
  assert.deepEqual(partial.items[0].proposals[0].content.beats[0].subjects, [
    "char-ryan",
    "loc-park",
  ]);
  assert.deepEqual(partial.items[0].limitations, []);
  // Without a roster nothing is checked.
  assert.deepEqual(
    pack("story-planner", request("story-planner", "outline"), item([outline]))
      .items[0].proposals[0].content.beats[0].subjects,
    ["Ryan"],
  );

  const drafted = structuredClone(manuscript);
  (drafted.units[0].texts[1] as any).speaker = "char-ghost";
  drafted.units[0].subjects.push("char-ghost");
  const written = pack(
    "manuscript",
    request("manuscript", "write", { sources: [roster, places] }),
    item([{ kind: "manuscript", subjectId: "book", content: drafted }]),
  );
  assert.equal(written.status, "succeeded");
  const unit = written.items[0].proposals[0].content.units[0];
  assert.deepEqual(unit.subjects, ["char-ryan"]);
  assert.ok(!("speaker" in unit.texts[1]));
  assert.equal(written.items[0].limitations.length, 2);
  assert.ok(
    bookletContentV2Schema.safeParse(written.items[0].proposals[0].content)
      .success,
  );
});

test("the art director's facts and style come from their sources, not from the model's copy", () => {
  const spec = good.find((c) => c.operation === "character_spec")!;
  const r = sent(spec);
  r.sources.push(
    source("style", {
      kind: "style",
      direction: "Soft watercolour.",
      letteringDirection: "Round.",
      exclusions: [],
    }),
  );
  const mangled = {
    kind: "image-spec",
    subjectId: "subject-1",
    content: {
      purpose: "Sheet.",
      requiredFeatures: [
        "Wears a green coat.",
        "Blue shoes.",
        { statement: "Blue shoes." },
      ],
      style: { direction: "Invented." },
    },
  };
  const packed = pack("art-director", r, item([mangled]));
  assert.equal(
    packed.status,
    "succeeded",
    JSON.stringify(packed.items[0].limitations),
  );
  const content = packed.items[0].proposals[0].content;
  assert.deepEqual(content.requiredFeatures, [
    "Wears a yellow coat.",
    { statement: "Is five.", source: "brief" },
    "Wears a green coat.",
    "Blue shoes.",
  ]);
  assert.equal(content.style.direction, "Soft watercolour.");
  // The facts arrive even when the model returned none.
  const bare = pack(
    "art-director",
    r,
    item([
      {
        ...mangled,
        content: { purpose: "Sheet.", requiredFeatures: "none", style: {} },
      },
    ]),
  );
  assert.equal(bare.items[0].proposals[0].content.requiredFeatures.length, 2);
});

test("an image spec without a style takes the one style source; broken content names the parser error", () => {
  // Real journey 2: the model copied the nested style into the encoded content and dropped a brace.
  const spec = good.find((c) => c.operation === "character_spec")!;
  const r = sent(spec);
  // sent() copies shallowly, so an earlier test's pushed style may be present: keep exactly one.
  r.sources = [
    ...r.sources.filter((s: any) => s.content?.kind !== "style"),
    source("style", {
      kind: "style",
      direction: "Soft watercolour.",
      letteringDirection: "Round.",
      exclusions: [],
    }),
  ];
  const proposal = (content: object) => ({
    kind: "image-spec",
    subjectId: "subject-1",
    content,
  });
  const packed = pack(
    "art-director",
    r,
    item([proposal({ purpose: "Sheet.", requiredFeatures: [] })]),
  );
  assert.equal(
    packed.status,
    "succeeded",
    JSON.stringify(packed.items[0].limitations),
  );
  assert.equal(
    packed.items[0].proposals[0].content.style.direction,
    "Soft watercolour.",
  );
  const withContent = (content: string) =>
    pack("art-director", r, {
      items: [
        {
          ...item([]).items[0],
          proposals: [
            // item() would encode it; this is the model's own string.
            { ...proposal({}), content },
          ],
        },
      ],
    });
  // One brace short at the end is closed (staging 2026-12-21, run bd58ed86: a style closed
  // two of its three objects and the work failed).
  const closed = withContent(
    '{"purpose":"Sheet.","requiredFeatures":[],"extra":{"a":{}}',
  );
  assert.equal(
    closed.items[0].status,
    "succeeded",
    JSON.stringify(closed.items[0].limitations),
  );
  assert.equal(closed.items[0].proposals[0].content.purpose, "Sheet.");
  // Anything else stays refused.
  const broken = withContent('{"purpose":"Sheet.","requiredFeatures":[}');
  assert.equal(broken.items[0].status, "failed");
  assert.match(
    broken.items[0].limitations.at(-1),
    /must be one JSON object \(Expecting/,
  );
});

test("the page composer names only text IDs and offsets; code supplies the rest from the request and manuscript", () => {
  const paginate = good.find((c) => c.operation === "paginate")!;
  const r = sent(paginate);
  const model = {
    pages: [
      {
        id: "wrong-cover",
        role: "story",
        panels: [
          {
            id: "panel-1",
            lettering: [{ textId: "text-1", start: 0, end: 20 }],
          },
        ],
      },
      {
        id: "wrong-page",
        role: "cover",
        panels: [
          {
            id: "panel-1",
            noText: false,
            lettering: [
              {
                textId: "text-2",
                start: 0,
                end: 6,
                text: "Hullo!",
                kind: "narration",
                speaker: "someone",
              },
            ],
          },
          { id: "panel-2", noText: false, lettering: [] },
        ],
      },
    ],
  };
  const positional = structuredClone(r);
  positional.items[0].input.pages = [
    { id: "page-cover", role: "cover" },
    { id: "page-1", role: "story" },
  ];
  const packed = pack(
    "page-composer",
    positional,
    item([{ kind: "x", subjectId: "y", content: model }]),
  );
  assert.equal(
    packed.status,
    "succeeded",
    JSON.stringify(packed.items[0].limitations),
  );
  assert.ok(
    packed.items[0].limitations.some((l: string) =>
      /set from input\.pages by position/.test(l),
    ),
  );
  const content = packed.items[0].proposals[0].content;
  assert.deepEqual(
    [content.canvas, content.direction, packed.items[0].proposals[0].subjectId],
    [canvas, "ltr", "book"],
  );
  assert.deepEqual(
    content.pages.map((p: any) => [p.id, p.role]),
    [
      ["page-1", "story"],
      ["page-cover", "cover"],
    ].reverse(),
  );
  assert.ok(bookletContentV2Schema.safeParse(content).success);
  // The same layout with the right IDs is matched by ID, and the model's own text copy is replaced.
  const right = structuredClone(model);
  right.pages[0].id = "page-cover";
  right.pages[0].role = "cover";
  right.pages[1].id = "page-1";
  right.pages[1].role = "story";
  const byId = pack(
    "page-composer",
    r,
    item([{ kind: "book-layout", subjectId: "book", content: right }]),
  );
  assert.equal(
    byId.status,
    "succeeded",
    JSON.stringify(byId.items[0].limitations),
  );
  assert.deepEqual(byId.items[0].limitations, []);
  const span =
    byId.items[0].proposals[0].content.pages[1].panels[0].lettering[0];
  assert.deepEqual(span, {
    textId: "text-2",
    start: 0,
    end: 6,
    text: "Hello!",
    kind: "dialogue",
    speaker: "char-ryan",
  });
  assert.equal(
    byId.items[0].proposals[0].content.pages[1].panels[1].noText,
    true,
  );
  // A span naming only its text is the whole text (real journey 2: the model's own
  // counts were off by up to 28 code points).
  const whole: any = structuredClone(right);
  for (const page of whole.pages)
    for (const panel of page.panels)
      panel.lettering = panel.lettering.map(({ textId }: any) => ({ textId }));
  const filled = pack(
    "page-composer",
    r,
    item([{ kind: "book-layout", subjectId: "book", content: whole }]),
  );
  assert.equal(
    filled.status,
    "succeeded",
    JSON.stringify(filled.items[0].limitations),
  );
  assert.deepEqual(
    filled.items[0].proposals[0].content.pages.flatMap((p: any) =>
      p.panels.flatMap((x: any) => x.lettering),
    ),
    byId.items[0].proposals[0].content.pages.flatMap((p: any) =>
      p.panels.flatMap((x: any) => x.lettering),
    ),
  );
  // An offset outside the manuscript text still fails the item.
  right.pages[1].panels[0].lettering[0].end = 99;
  assert.match(
    broken(
      "page-composer",
      r,
      item([{ kind: "book-layout", subjectId: "book", content: right }]),
    ),
    /span textId\/start\/end invalid: .*text-2/,
  );
  right.pages[1].panels[0].lettering[0].end = 6;
  right.pages[1].panels[0].lettering[0].textId = "text-9";
  assert.match(
    broken(
      "page-composer",
      r,
      item([{ kind: "book-layout", subjectId: "book", content: right }]),
    ),
    /span textId\/start\/end invalid: .*text-9/,
  );
});

test("composing copies each panel's id, noText and lettering from the cited layout", () => {
  const compose = good.find((c) => c.operation === "compose")!;
  const r = sent(compose);
  // Reordered panels with valid layout IDs match by ID (never by position).
  const model = {
    pageId: "wrong",
    panels: [
      {
        id: layout.pages[1].panels[1].id,
        noText: true,
        lettering: [],
        action: "Second panel action.",
      },
      {
        id: layout.pages[1].panels[0].id,
        noText: true,
        lettering: [{ textId: "text-2", start: 0, end: 1 }],
        action: "A wave.",
      },
    ],
  };
  const packed = pack(
    "page-composer",
    r,
    item([{ kind: "page-spec", subjectId: "wrong", content: model }]),
  );
  assert.equal(
    packed.status,
    "succeeded",
    JSON.stringify(packed.items[0].limitations),
  );
  const proposal = packed.items[0].proposals[0];
  assert.deepEqual(
    [proposal.subjectId, proposal.content.pageId],
    ["page-1", "page-1"],
  );
  assert.deepEqual(proposal.content.panels, [
    { ...layout.pages[1].panels[0], action: "A wave." },
    { ...layout.pages[1].panels[1], action: "Second panel action." },
  ]);
  assert.match(
    packed.items[0].limitations.join(" "),
    /pageId wrong was replaced by the requested page-1/,
  );
  assert.ok(bookletContentV2Schema.safeParse(proposal.content).success);

  // Unknown panel IDs fail the item instead of silently attaching to the wrong lettering (#251).
  const badId = pack(
    "page-composer",
    r,
    item([
      {
        kind: "page-spec",
        subjectId: "page-1",
        content: {
          pageId: "page-1",
          panels: [{ id: "x", noText: false, lettering: [], action: "Wrong." }],
        },
      },
    ]),
  );
  assert.equal(badId.status, "failed");
  assert.match(
    badId.items[0].limitations.join(" "),
    /unknown panel id not in layout: x/,
  );

  // Partial panel IDs also fail instead of falling back to position (#251).
  const partialIds = pack(
    "page-composer",
    r,
    item([
      {
        kind: "page-spec",
        subjectId: "page-1",
        content: {
          pageId: "page-1",
          panels: [
            {
              id: layout.pages[1].panels[1].id,
              noText: false,
              lettering: [],
              action: "Panel 2.",
            },
            { noText: false, lettering: [], action: "Missing id." },
          ],
        },
      },
    ]),
  );
  assert.equal(partialIds.status, "failed");
  assert.match(
    partialIds.items[0].limitations.join(" "),
    /every panel must carry a valid panel id/,
  );
});

test("the reviewer's coverage comes from its request and unknown evidence IDs are dropped", () => {
  const review = good.find((c) => c.operation === "image")!;
  const r = sent(review);
  const content = {
    coverage: { targetIds: ["something-else"], referencePositions: [4] },
    disposition: "pass",
    limitations: [],
    findings: [
      { ...finding, evidenceIds: ["book-concept", "asset-1", "invented-9"] },
    ],
  };
  const packed = pack(
    "quality-reviewer",
    r,
    item([{ kind: "assessment", subjectId: "wrong", content }]),
  );
  assert.equal(
    packed.status,
    "succeeded",
    JSON.stringify(packed.items[0].limitations),
  );
  const out = packed.items[0].proposals[0].content;
  assert.deepEqual(
    [
      out.coverage.targetIds,
      out.coverage.referencePositions,
      out.coverage.continuityPairs,
      out.coverage.assetIds,
    ],
    [["book-concept"], [0], [], ["asset-1"]],
  );
  assert.deepEqual(out.findings[0].evidenceIds, ["book-concept", "asset-1"]);
  assert.match(
    packed.items[0].limitations[0],
    /^contract: unknown evidenceIds dropped: invented-9/,
  );
  assert.ok(bookletAssessmentV2Schema.safeParse(out).success);
  // A request with no coverage at all still packs: the model may leave it out.
  const bare = { ...content };
  delete (bare as { coverage?: unknown }).coverage;
  assert.equal(
    pack(
      "quality-reviewer",
      r,
      item([{ kind: "assessment", subjectId: "x", content: bare }]),
    ).status,
    "succeeded",
  );
});

test("a batched text review packs each item on its own: one broken item fails alone and the result is partial (K9)", () => {
  const review = good.find((c) => c.operation === "text")!;
  const base = sent(review);
  const targets = ["book-concept", "book-outline", "book-roster"];
  const r = {
    ...base,
    items: targets.map((target, n) => ({
      itemId: "review-" + (n + 1),
      input: {
        targetIds: [target],
        targetHash: String(n + 1).repeat(64),
        referencePositions: [],
        continuityPairs: [],
      },
    })),
  };
  const verdict = (target: string, disposition: string) => ({
    kind: "assessment",
    subjectId: target,
    content: JSON.stringify({
      coverage: {},
      findings: [],
      disposition,
      limitations: [],
    }),
  });
  const packed = pack("quality-reviewer", r, {
    items: [
      {
        itemId: "review-1",
        status: "succeeded",
        proposals: [verdict("book-concept", "pass")],
        limitations: [],
      },
      // Not one of the four dispositions: this item alone fails.
      {
        itemId: "review-2",
        status: "succeeded",
        proposals: [verdict("book-outline", "approved")],
        limitations: [],
      },
      {
        itemId: "review-3",
        status: "succeeded",
        proposals: [verdict("book-roster", "pass")],
        limitations: [],
      },
    ],
  });
  assert.equal(packed.status, "partial");
  assert.deepEqual(
    packed.items.map((i: any) => i.status),
    ["succeeded", "failed", "succeeded"],
  );
  // Each assessment is bound to its own item's target and hash.
  for (const [n, target] of [0, 2].map((n) => [n, targets[n]] as const)) {
    const content = packed.items[n].proposals[0].content;
    assert.deepEqual(content.coverage.targetIds, [target]);
    assert.ok(bookletAssessmentV2Schema.safeParse(content).success);
  }
  for (const id of ["assess", "assess-picture", "assess-asked"])
    assert.match(
      node("quality-reviewer", id).prompt_template[0].text,
      /With several items, judge each item on its own; another item's result never decides this one\./,
    );
});

test("the reviewer's three pack nodes are the same code, and its prompt no longer names orderedPixelInputs", () => {
  const code = ["pack", "pack-picture", "pack-asked"].map(
    (id) => node("quality-reviewer", id).code as string,
  );
  assert.equal(code[1], code[0]);
  assert.equal(code[2], code[0]);
  for (const id of ["assess", "assess-picture", "assess-asked"])
    assert.doesNotMatch(
      node("quality-reviewer", id).prompt_template[0].text,
      /orderedPixelInputs/,
    );
  assert.match(
    prompt("quality-reviewer"),
    /attached originals follow references, counting from zero/,
  );
  // The five specialists share one tail: everything from the imports on.
  const tail = (role: Role, id = "pack") =>
    (node(role, id).code as string).slice(
      (node(role, id).code as string).indexOf("import json, re"),
    );
  for (const role of roles)
    assert.equal(tail(role), tail("story-planner"), role);
});

test("requests missing an operation's inputs are refused before the model runs, naming the field", () => {
  const refused = (
    role: Role,
    operation: string,
    more: object,
    field: RegExp,
  ) =>
    assert.throws(
      () =>
        run(role, "validate", {
          request: JSON.stringify(request(role, operation, more)),
          execution_ready: "true",
        }),
      field,
      `${role} ${operation}`,
    );
  refused("story-planner", "cast", {}, /constraints\.maxCharacters/);
  refused(
    "story-planner",
    "locations",
    { constraints: { maxCharacters: 1 } },
    /constraints\.maxLocations/,
  );
  refused("art-director", "character_spec", {}, /input\.descriptionRevisionId/);
  refused(
    "art-director",
    "location_spec",
    {
      items: [
        { itemId: "item-1", input: { descriptionRevisionId: "missing" } },
      ],
    },
    /One explicit immutable description/,
  );
  refused(
    "page-composer",
    "paginate",
    { constraints: { canvas } },
    /constraints\.direction, constraints\.storyPages, constraints\.includeCover, constraints\.maxPanelsPerPage/,
  );
  refused(
    "page-composer",
    "paginate",
    {
      constraints: {
        canvas,
        direction: "ltr",
        storyPages: 1,
        includeCover: false,
        maxPanelsPerPage: 1,
      },
    },
    /One selected manuscript/,
  );
  refused(
    "page-composer",
    "compose",
    { sources: [source("book-layout", layout)] },
    /input\.pageIds/,
  );
  refused(
    "page-composer",
    "compose",
    { items: [{ itemId: "item-1", input: { pageIds: ["page-1"] } }] },
    /One selected layout/,
  );
  refused("story-planner", "concept", { items: [{ input: {} }] }, /itemId/);
});

test("the Quality Reviewer's prompt holds the blocking image problems (D15), the same in all three of its checks", () => {
  // The owner's list, under "Blocking problems for an image check (D15)" in the plan.
  const plan = readFileSync(
    resolve("docs/features/booklet-generation/responsiveness-plan.md"),
    "utf8",
  );
  const section = plan.slice(
    plan.indexOf("### Blocking problems for an image check (D15)"),
  );
  const blocking = section
    .slice(0, section.indexOf("\n### ", 10))
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim().replace(/;$/, ""));
  assert.equal(blocking.length, 6);
  const text = prompt("quality-reviewer").replace(/\s+/g, " ");
  for (const problem of blocking)
    assert.ok(text.includes(problem.replace(/\s+/g, " ")), problem);
  assert.match(
    text,
    /Record anything else you notice in a picture as an advisory finding, not a limitation/,
  );
  assert.match(
    text,
    /an item whose input carries prepared is the request check/,
  );
  for (const id of ["assess-picture", "assess-asked"])
    assert.equal(
      node("quality-reviewer", id).prompt_template[0].text,
      prompt("quality-reviewer"),
      id,
    );
  assert.match(
    text,
    /constraints\.lockedText, when present, names an accepted manuscript revision/,
  );
  assert.match(text, /never covers lettering that differs from that revision/);
});

test("the two checks pack their own items, and the join returns one result in the request's order", () => {
  const hash = (c: string) => c.repeat(64);
  const scope = {
    targetIds: ["picture"],
    targetHash: hash("a"),
    referencePositions: [0],
    continuityPairs: [],
  };
  const full = {
    contractVersion: 2,
    invocationId: "review-invocation",
    callId: "review",
    service: "quality-reviewer",
    operation: "image",
    intent: "create",
    items: [
      { itemId: "review", input: scope },
      {
        itemId: "request",
        input: {
          ...scope,
          prepared: { callId: "prepare", requestHash: hash("b") },
        },
      },
    ],
    sources: [],
    references: [
      {
        assetId: "asset",
        sha256: hash("c"),
        bytes: 10,
        nativeFileId: "file-1",
      },
    ],
    constraints: { checks: 2 },
  };
  const split = run("quality-reviewer", "validate", {
    request: JSON.stringify(full),
    references: [{ id: "file-1" }],
    execution_ready: "true",
  });
  assert.equal(split.checks, "2");
  const answer = (part: string, disposition: string) => {
    const item = JSON.parse(part).items[0];
    return run(
      "quality-reviewer",
      "pack-" + (item.itemId === "review" ? "picture" : "asked"),
      {
        request: part,
        response: {
          items: [
            {
              itemId: item.itemId,
              status: "succeeded",
              limitations: [],
              proposals: [
                {
                  kind: "assessment",
                  subjectId: "picture",
                  content: JSON.stringify({
                    coverage: {
                      targetIds: ["picture"],
                      referencePositions: [0],
                    },
                    disposition,
                    limitations: [],
                    findings: [],
                  }),
                },
              ],
            },
          ],
        },
      },
    ).result;
  };
  const joined = JSON.parse(
    run("quality-reviewer", "join", {
      request: split.request,
      asked: answer(split.asked, "pass"),
      picture: answer(split.picture, "pass"),
    }).result,
  );
  assert.deepEqual(
    joined.items.map((i: any) => i.itemId),
    ["review", "request"],
  );
  assert.equal(joined.status, "succeeded");
  assert.deepEqual(
    joined.items.map((i: any) => i.proposals[0].content.requestHash),
    [null, hash("b")],
  );
  // One check returns no branch requests.
  const one = run("quality-reviewer", "validate", {
    request: JSON.stringify({
      ...full,
      items: [full.items[0]],
      constraints: {},
    }),
    references: [{ id: "file-1" }],
    execution_ready: "true",
  });
  assert.deepEqual([one.checks, one.picture, one.asked], ["1", "", ""]);
});

test("the specialists that read the creator's answers let the latest one win over the brief, concept and outline (#271)", () => {
  // Staging Book C: the concept kept seven friends, the creator chose two, and the cast asked again.
  const rule =
    "Where one conflicts with constraints.brief, the concept or the outline, the latest answer wins for what its question asked; package counts and these rules still apply.";
  const artRule =
    "Where one conflicts with constraints.brief, the concept, the outline or the description, the latest answer wins for what its question asked; package counts and these rules still apply.";
  for (const role of ["story-planner", "manuscript"] as const) {
    assert.ok(prompt(role).includes(rule), role);
    assert.match(prompt(role), /do not return needs_input for that conflict/);
  }
  assert.ok(prompt("art-director").includes(artRule), "art-director");
  assert.match(
    prompt("art-director"),
    /do not return needs_input for that conflict/,
  );
  assert.match(
    prompt("page-composer"),
    /the concept, the outline, the manuscript's action or a description, the latest answer wins/,
  );
  // Book C again: "two" says how many, not which, and the cast still asked (replay 2026-12-22).
  assert.match(
    prompt("story-planner"),
    /an answer gives only a number or leaves the choice to you, that is a decision made, not a conflict or a missing fact/,
  );
  const reviews = apps["quality-reviewer"].workflow.graph.nodes
    .filter((n: any) => n.data.type === "llm")
    .map((n: any) => n.data.prompt_template[0].text as string);
  assert.equal(reviews.length, 3);
  for (const text of reviews) {
    // The page writer may follow an answer over the manuscript's action: so must its reviewer.
    assert.ok(
      text.includes(
        "the concept, the outline, the manuscript's action or the description, the latest answer wins",
      ),
    );
    assert.match(text, /not defective for departing from them/);
    assert.match(text, /constraints\.lockedText, when present/);
    // What the creator kept is excused; content unsafe for a child never is (ADR 0002).
    assert.match(text, /constraints\.creatorKeeps, when present/);
    assert.match(text, /It never covers content unsafe for a child/);
    assert.match(text, /That stays confirmed, whatever the creator chose/);
  }
});

test("unified Dify batch (#251): supersededFacts, existingSubjects check, title/credit order, and inner finding remap", () => {
  // 1. Art Director drops supersededFacts when creatorAnswers or revise feedback exists, and ignores it otherwise.
  const spec = good.find((c) => c.operation === "character_spec")!;
  const adReq = sent(spec);
  adReq.constraints = {
    ...adReq.constraints,
    creatorAnswers: [{ question: "Coat?", answer: "Blue jacket." }],
  };
  const adPacked = pack(
    "art-director",
    adReq,
    item([
      {
        kind: "image-spec",
        subjectId: "subject-1",
        content: {
          purpose: "Sheet.",
          supersededFacts: ["Wears a green coat."],
          requiredFeatures: ["Wears a green coat.", "Wears a blue jacket."],
          style: { direction: "Invented." },
        },
      },
    ]),
  );
  assert.equal(
    adPacked.status,
    "succeeded",
    JSON.stringify(adPacked.items[0].limitations),
  );
  const adContent = adPacked.items[0].proposals[0].content;
  assert.equal("supersededFacts" in adContent, false);
  assert.ok(
    !adContent.requiredFeatures.some((f: any) =>
      String(typeof f === "string" ? f : f.statement).includes("green coat"),
    ),
  );
  assert.ok(
    adContent.requiredFeatures.some((f: any) =>
      String(typeof f === "string" ? f : f.statement).includes("blue jacket"),
    ),
  );
  // Without creatorAnswers or revise feedback, supersededFacts is ignored (key still stripped).
  const unguardedReq = sent(spec);
  const unguardedPacked = pack(
    "art-director",
    unguardedReq,
    item([
      {
        kind: "image-spec",
        subjectId: "subject-1",
        content: {
          purpose: "Sheet.",
          supersededFacts: ["Wears a green coat."],
          requiredFeatures: ["Wears a green coat."],
          style: { direction: "Invented." },
        },
      },
    ]),
  );
  assert.equal(unguardedPacked.status, "succeeded");
  assert.equal(
    "supersededFacts" in unguardedPacked.items[0].proposals[0].content,
    false,
  );
  assert.match(
    unguardedPacked.items[0].limitations.join(" "),
    /supersededFacts ignored/,
  );

  // 2. Manuscript drops an unknown speaker or subject when existingSubjects is provided, allows book targetId, and splits mixed title/credit units.
  const msReq = request("manuscript", "write", {
    items: [
      {
        itemId: "item-1",
        targetId: "book",
        input: {
          existingSubjects: [
            { id: "char-ryan", kind: "character", label: "Ryan" },
          ],
        },
      },
    ],
  });
  const badMs = structuredClone(manuscript);
  (badMs.units[0].texts[1] as any).speaker = "char-maya";
  (badMs.units[0] as any).subjects = ["book", "char-ryan", "char-maya"];
  const droppedMs = pack(
    "manuscript",
    msReq,
    item([{ kind: "manuscript", subjectId: "book", content: badMs }]),
  );
  // One wrong name must not fail the whole story.
  assert.equal(
    droppedMs.status,
    "succeeded",
    JSON.stringify(droppedMs.items[0].limitations),
  );
  const droppedUnit = droppedMs.items[0].proposals[0].content.units[0];
  assert.deepEqual(droppedUnit.subjects, ["book", "char-ryan"]);
  assert.equal("speaker" in droppedUnit.texts[1], false);
  assert.match(
    droppedMs.items[0].limitations.join(" "),
    /unknown unit subjects dropped: char-maya.*unknown speaker dropped: char-maya/,
  );

  const reorderedMs = {
    kind: "manuscript",
    units: [
      {
        id: "u-story",
        subjects: ["book", "char-ryan"],
        texts: [
          { id: "t-story", kind: "narration", text: "Once upon a time." },
        ],
      },
      {
        id: "u-mixed",
        subjects: ["char-ryan"],
        texts: [
          { id: "t-credit", kind: "credit", text: "By Ali" },
          { id: "t-title", kind: "title", text: "The Kite" },
          { id: "t-story-2", kind: "narration", text: "And off they flew." },
        ],
      },
    ],
  };
  const okMs = pack(
    "manuscript",
    msReq,
    item([{ kind: "manuscript", subjectId: "book", content: reorderedMs }]),
  );
  assert.equal(
    okMs.status,
    "succeeded",
    JSON.stringify(okMs.items[0].limitations),
  );
  assert.equal(okMs.items[0].proposals[0].content.units[0].id, "cover-texts");
  assert.deepEqual(
    okMs.items[0].proposals[0].content.units[0].texts.map((t: any) => t.kind),
    ["title", "credit"],
  );
  assert.match(
    okMs.items[0].limitations.join(" "),
    /title\/credit texts moved to the front/,
  );

  // 3. Quality Reviewer remaps inner panel IDs (confirmed & advisory) but never foreign referenced artifact/revision IDs.
  const qrBase = good.find((c) => c.operation === "image")!;
  const qrReq = sent(qrBase);
  const targetId = qrReq.items[0].input.targetIds[0];
  qrReq.sources.push({
    artifactId: targetId,
    revisionId: "rev-target-panels",
    contentHash: "a".repeat(64),
    content: {
      kind: "page-spec",
      descriptionRevisionId: "char-nour-description",
      panels: [{ id: "panel-inner-1" }],
    },
  });
  const qrPacked = pack(
    "quality-reviewer",
    qrReq,
    item([
      {
        kind: "assessment",
        subjectId: targetId,
        content: {
          coverage: { targetIds: [targetId], referencePositions: [] },
          disposition: "repair",
          limitations: [],
          findings: [
            {
              ...finding,
              id: "f-inner",
              targetId: "panel-inner-1",
              classification: "confirmed",
              evidenceIds: [],
            },
            {
              ...finding,
              id: "f-inner-adv",
              targetId: "panel-inner-1",
              classification: "advisory",
              evidenceIds: [],
            },
            {
              ...finding,
              id: "f-foreign",
              targetId: "char-nour-description",
              classification: "confirmed",
              evidenceIds: [],
            },
          ],
        },
      },
    ]),
  );
  assert.equal(qrPacked.status, "succeeded");
  const qrContent = qrPacked.items[0].proposals[0].content;
  assert.equal(qrContent.disposition, "repair");
  const innerConfirmed = qrContent.findings.find(
    (f: any) => f.id === "f-inner",
  );
  const innerAdv = qrContent.findings.find((f: any) => f.id === "f-inner-adv");
  assert.equal(innerConfirmed.targetId, targetId);
  assert.ok(innerConfirmed.evidenceIds.includes("panel-inner-1"));
  assert.equal(innerAdv.targetId, targetId);
  assert.ok(innerAdv.evidenceIds.includes("panel-inner-1"));
  assert.equal(
    qrContent.findings.some((f: any) => f.id === "f-foreign"),
    false,
  );
  assert.match(qrContent.limitations.join(" "), /char-nour-description/);
});

test("a picture finding that names its own page, panel or text stays a finding on the picture (#251)", () => {
  // The specification is a source beside the picture, so its IDs are not the target's own.
  const review = (named: string, extra: unknown[] = []) => {
    const r = sent(good.find((c) => c.operation === "image")!);
    const targetId = r.items[0].input.targetIds[0];
    const source = (artifactId: string, content: unknown) => ({
      artifactId,
      revisionId: `rev-${artifactId}`,
      contentHash: "a".repeat(64),
      content,
    });
    const page = (n: number) => ({
      id: `page-${n}`,
      panels: [{ id: `page-${n}-panel-2`, lettering: [] }],
    });
    r.sources.push(
      source("page-3-spec", {
        kind: "page-spec",
        pageId: "page-3",
        panels: [{ id: "page-3-panel-2", lettering: [{ textId: "text-2" }] }],
      }),
      source("layout", { kind: "book-layout", pages: [page(3), page(5)] }),
      source("words", {
        kind: "manuscript",
        units: [{ id: "unit-9", texts: [{ id: "text-9" }] }],
      }),
      ...extra,
    );
    const packed = pack(
      "quality-reviewer",
      r,
      item([
        {
          kind: "assessment",
          subjectId: targetId,
          content: {
            coverage: { targetIds: [targetId], referencePositions: [] },
            disposition: "repair",
            limitations: [],
            findings: [
              {
                ...finding,
                targetId: named,
                classification: "confirmed",
                evidenceIds: [],
              },
            ],
          },
        },
      ]),
    );
    return { targetId, picture: packed.items[0].proposals[0].content };
  };
  for (const named of ["page-3", "page-3-panel-2", "text-2"]) {
    const { targetId, picture } = review(named);
    assert.equal(picture.disposition, "repair", named);
    assert.equal(picture.findings[0].targetId, targetId);
    assert.ok(picture.findings[0].evidenceIds.includes(named));
  }
  // Another page's fault never becomes a confirmed fault of this picture.
  for (const named of ["page-5", "page-5-panel-2", "text-9"]) {
    const { picture } = review(named);
    assert.notEqual(picture.disposition, "repair", named);
    assert.deepEqual(picture.findings, [], named);
  }
});

test("two page specifications beside a picture never decide whose fault a finding is (#251)", () => {
  const r = sent(good.find((c) => c.operation === "image")!);
  const targetId = r.items[0].input.targetIds[0];
  for (const n of [3, 5])
    r.sources.push({
      artifactId: `page-${n}-spec`,
      revisionId: `rev-page-${n}`,
      contentHash: "a".repeat(64),
      content: {
        kind: "page-spec",
        pageId: `page-${n}`,
        panels: [{ id: `page-${n}-panel-2`, lettering: [] }],
      },
    });
  const packed = pack(
    "quality-reviewer",
    r,
    item([
      {
        kind: "assessment",
        subjectId: targetId,
        content: {
          coverage: { targetIds: [targetId], referencePositions: [] },
          disposition: "repair",
          limitations: [],
          findings: [
            {
              ...finding,
              targetId: "page-5-panel-2",
              classification: "confirmed",
              evidenceIds: [],
            },
          ],
        },
      },
    ]),
  );
  assert.deepEqual(packed.items[0].proposals[0].content.findings, []);
});
