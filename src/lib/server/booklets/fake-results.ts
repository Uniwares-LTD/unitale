import "server-only";
import { z } from "zod";
import { fingerprint } from "../foundation/canonical";
import {
  bookletAssessmentV2Schema,
  bookletContentV2Schema,
  bookletSourceV2Schema,
  type BookletContentV2,
} from "../../../project/booklets/contracts-v2";
import { bookletConflict } from "./context";
import { id } from "./documents";
import {
  reviewInputV2Schema,
  type ProductionV2,
  type WorkV2,
} from "./documents-v2";

type Content<K extends BookletContentV2["kind"]> = Extract<
  BookletContentV2,
  { kind: K }
>;
type Proposal = { subjectId: string; kind: string; content: unknown };
const requestSchema = z.object({
  invocationId: id,
  callId: id,
  service: z.string(),
  operation: z.string(),
  intent: z.enum(["create", "revise"]),
  items: z
    .array(
      z.object({
        itemId: id,
        input: z.record(z.string(), z.json()),
        targetId: id.optional(),
        targetIds: z.array(id).optional(),
        baseline: z.json().optional(),
      }),
    )
    .min(1),
  sources: z.array(
    bookletSourceV2Schema.extend({ content: bookletContentV2Schema }),
  ),
  references: z.array(z.object({ assetId: id })),
  constraints: z.record(z.string(), z.json()),
});
type Request = z.infer<typeof requestSchema>;
type Item = Request["items"][number];
const imageSettings = z.object({
  settings: z.object({ count: z.number().int().min(1).max(10) }),
});

function invalid(message: string): never {
  // Thrown before anything is saved, and never replaced by a real call.
  throw bookletConflict("The simulated result is unavailable: " + message);
}
function only<K extends BookletContentV2["kind"]>(request: Request, kind: K) {
  const found = request.sources.filter((s) => s.content.kind === kind);
  if (found.length !== 1) invalid(`one selected ${kind} is required.`);
  return found[0].content as Content<K>;
}

/** A result that meets the same contract as the specialist's own packing step.
 * It depends only on the saved request and book, so a repeat is identical. */
export function fakeResult(work: WorkV2, production: ProductionV2) {
  const request = requestSchema.parse(work.requestPayload);
  const identity = {
    contractVersion: 2 as const,
    invocationId: request.invocationId,
    callId: request.callId,
    service: request.service,
    operation: request.operation,
    status: "succeeded" as const,
  };
  if (request.service === "image-executor") {
    const item = request.items[0];
    const { settings } = imageSettings.parse(item.input.prepared);
    return {
      ...identity,
      items: [
        {
          itemId: item.itemId,
          status: "succeeded" as const,
          // No native file exists. The picture is drawn when it is retained.
          outputs: Array.from({ length: settings.count }, (_, index) => ({
            outputKey: `${request.callId}:${index}`,
            placeholder: { version: 1 as const, output: index },
          })),
        },
      ],
    };
  }
  const sources = request.sources.map(
    ({ artifactId, revisionId, contentHash }) => ({
      artifactId,
      revisionId,
      contentHash,
    }),
  );
  return {
    ...identity,
    items: request.items.map((item, index) => ({
      itemId: item.itemId,
      status: "succeeded" as const,
      proposals: (request.service === "quality-reviewer"
        ? [review(request, item, sources)]
        : create(request, item, index, work, production)
      ).map((proposal) => ({ ...proposal, sources })),
    })),
  };
}

function review(
  request: Request,
  item: Item,
  sources: z.infer<typeof bookletSourceV2Schema>[],
): Proposal {
  const scope = reviewInputV2Schema.parse(item.input);
  const prepared = z
    .object({ requestHash: z.string() })
    .safeParse(scope.prepared);
  return {
    subjectId: item.targetId ?? scope.targetIds[0],
    kind: "assessment",
    content: bookletAssessmentV2Schema.parse({
      mode: request.operation,
      targetHash: scope.targetHash,
      disposition: "pass",
      requestHash: prepared.data?.requestHash ?? null,
      sources,
      coverage: {
        targetIds: scope.targetIds,
        referencePositions: scope.referencePositions,
        assetIds: scope.referencePositions.map(
          (position) => request.references[position].assetId,
        ),
        continuityPairs: scope.continuityPairs,
      },
      findings: [],
      // The source record marks this as simulated. A pass allows no limitations.
      limitations: [],
    }),
  };
}

function create(
  request: Request,
  item: Item,
  index: number,
  work: WorkV2,
  p: ProductionV2,
): Proposal[] {
  const { operation } = request;
  const arabic = p.brief.language.tag.split("-")[0] === "ar";
  // The call's own tag makes every new attempt or revision visibly different.
  const tag = fingerprint([request.callId]).slice(0, 8);
  const sample = (en: string, ar: string) =>
    arabic ? `نص تجريبي ${tag}: ${ar}` : `TEST SAMPLE ${tag}: ${en}`;
  // D1=C: the real Manager reads these, so they form one coherent, varied
  // story instead of repeated filler. Fixed text keeps exact repeats equal.
  const line = (lines: readonly (readonly [string, string])[], n: number) => {
    const [en, ar] = lines[n % lines.length];
    return n < lines.length
      ? sample(en, ar)
      : sample(`${en} (${n + 1})`, `${ar} (${n + 1})`);
  };
  const selected = item.targetIds ?? (item.targetId ? [item.targetId] : []);
  const owners = p.subjects
    .filter((s) => s.artifacts.some((a) => work.targetIds.includes(a.id)))
    .map((s) => s.id);
  const subject =
    selected[0] ??
    (owners.length === 1 ? owners[0] : owners[index]) ??
    invalid("its target is missing.");
  const proposal = (content: BookletContentV2, subjectId = subject) => ({
    subjectId,
    kind: content.kind,
    content: bookletContentV2Schema.parse(content),
  });
  // A revision keeps whatever its baseline established.
  const previous = (subjectId: string) => {
    const raw = z
      .union([
        bookletContentV2Schema,
        z
          .object({ content: bookletContentV2Schema })
          .transform((v) => v.content),
      ])
      .safeParse(item.baseline).data;
    if (raw?.kind === "description" && selected.length <= 1) return raw;
    const artifacts = p.subjects
      .find((s) => s.id === subjectId)
      ?.artifacts.map((a) => a.id);
    const source = request.sources.find(
      (s) =>
        s.content.kind === "description" && artifacts?.includes(s.artifactId),
    );
    return source?.content.kind === "description" ? source.content : null;
  };
  const describe = (
    subjectId: string,
    subjectKind: "character" | "location",
    number: number,
  ) => {
    const before = previous(subjectId);
    return proposal(
      {
        ...(before ?? {
          name:
            (subjectKind === "character" ? fakeCast : fakePlaces)[
              (number - 1) % 4
            ][arabic ? 1 : 0] + (number > 4 ? ` ${number}` : ""),
          establishedFacts: [],
          continuityConstraints: [],
        }),
        kind: "description",
        subjectKind,
        description: line(
          subjectKind === "character" ? fakeCastText : fakePlaceText,
          number - 1,
        ),
      },
      subjectId,
    );
  };

  switch (operation) {
    case "concept":
      return [
        proposal({
          kind: "concept",
          title: sample("The Little Lantern", "الفانوس الصغير"),
          premise: sample(
            "When the village lights go out, a small paper lantern leads its friends through the evening garden and back home, learning that a little light is enough to be brave.",
            "عندما تنطفئ أضواء القرية، يقود فانوس ورقي صغير أصدقاءه عبر حديقة المساء إلى البيت، ويتعلم أن قليلًا من الضوء يكفي ليكون شجاعًا.",
          ),
          audience: p.brief.audience,
          tone: sample("Warm and gentle", "دافئ ولطيف"),
          constraints: [],
        }),
      ];
    case "outline":
      return [
        proposal({
          kind: "outline",
          summary: sample(
            "The lights go out, the friends set off together, face a dark bend in the path, and find their way home by the lantern's glow.",
            "تنطفئ الأضواء، ينطلق الأصدقاء معًا، يواجهون منعطفًا مظلمًا، ثم يجدون طريقهم إلى البيت بضوء الفانوس.",
          ),
          beats: fakeBeats.map(([beat, en, ar]) => ({
            id: `test-${beat}`,
            summary: sample(en, ar),
          })),
        }),
      ];
    case "cast":
    case "locations": {
      const kind = operation === "cast" ? "character" : "location";
      const limit = z
        .number()
        .int()
        .nonnegative()
        .parse(
          request.constraints[
            operation === "cast" ? "maxCharacters" : "maxLocations"
          ],
        );
      if (request.intent === "create") {
        // The book's own roster, plus any descriptions it must introduce.
        const named = selected.filter((target) => {
          const known = p.subjects.find((s) => s.id === target);
          return !known || known.kind === kind;
        });
        const subjects = (named.length ? named : [`test-${kind}-${tag}`]).slice(
          0,
          limit,
        );
        if (named.length > limit) invalid("the package limit is exceeded.");
        const book =
          p.subjects.find(
            (s) =>
              s.kind === "book" &&
              s.artifacts.some((a) => work.targetIds.includes(a.id)),
          )?.id ?? subject;
        return [
          ...subjects.map((s, i) => describe(s, kind, i + 1)),
          proposal({ kind: "roster", subjectIds: subjects }, book),
        ];
      }
      const targets = selected.filter(
        (target) => p.subjects.find((s) => s.id === target)?.kind === kind,
      );
      if (targets.length > limit) invalid("the package limit is exceeded.");
      if (targets.length)
        return targets.map((s, i) => describe(s, kind, i + 1));
      return [
        proposal({
          kind: "roster",
          subjectIds: p.subjects
            .filter((s) => s.kind === kind)
            .slice(0, limit)
            .map((s) => s.id),
        }),
      ];
    }
    case "reconcile_characters":
      return (selected.length ? selected : [subject]).map((s, i) =>
        describe(s, "character", i + 1),
      );
    case "reconcile_locations":
      return (selected.length ? selected : [subject]).map((s, i) =>
        describe(s, "location", i + 1),
      );
    case "write": {
      const { storyPages, includeCover } = p.creativeConfigSnapshot;
      return [
        proposal({
          kind: "manuscript",
          units: [
            ...(includeCover
              ? [
                  {
                    id: "test-cover",
                    texts: [
                      {
                        id: "test-title",
                        kind: "title",
                        text: sample("The Little Lantern", "الفانوس الصغير"),
                      },
                    ],
                  },
                ]
              : []),
            ...Array.from({ length: storyPages }, (_, page) => ({
              id: `test-unit-${page + 1}`,
              texts: [
                {
                  id: `test-text-${page + 1}`,
                  kind: "narration",
                  text: line(fakePages, page),
                },
              ],
            })),
          ],
        }),
      ];
    }
    case "style":
      return [
        proposal({
          kind: "style",
          direction: sample(
            "Soft watercolour shapes, warm evening light and gentle blues.",
            "أشكال مائية ناعمة، وضوء مسائي دافئ، ودرجات زرقاء هادئة.",
          ),
          letteringDirection: sample(
            "Large rounded lettering with high contrast, easy for early readers.",
            "حروف كبيرة مستديرة بتباين واضح، سهلة على القراء الصغار.",
          ),
          exclusions: [],
        }),
      ];
    case "sample_spec":
    case "character_spec":
    case "location_spec": {
      let requiredFeatures: Content<"image-spec">["requiredFeatures"] = [];
      if (operation !== "sample_spec") {
        const description = request.sources.filter(
          (s) =>
            s.revisionId === item.input.descriptionRevisionId &&
            s.content.kind === "description",
        );
        if (description.length !== 1) invalid("one description is required.");
        const facts = description[0].content as Content<"description">;
        // These must stay exact, so they never carry the test marker.
        requiredFeatures = [
          ...facts.establishedFacts,
          ...facts.continuityConstraints,
        ];
      }
      return [
        proposal({
          kind: "image-spec",
          purpose:
            operation === "character_spec"
              ? sample(
                  "A full-length view of the character in a calm pose.",
                  "صورة كاملة للشخصية في وضعية هادئة.",
                )
              : operation === "location_spec"
                ? sample(
                    "A wide view of the place at dusk.",
                    "منظر واسع للمكان عند الغروب.",
                  )
                : sample(
                    "A style sample: the lantern in the evening garden.",
                    "عينة للأسلوب: الفانوس في حديقة المساء.",
                  ),
          requiredFeatures,
          style:
            request.sources.find((s) => s.content.kind === "style")?.content ??
            {},
        }),
      ];
    }
    case "paginate":
      return [proposal(paginate(request, p))];
    case "compose": {
      const layout = only(request, "book-layout");
      return z
        .array(id)
        .min(1)
        .parse(item.input.pageIds)
        .map((pageId, index) => {
          const page =
            layout.pages.find((candidate) => candidate.id === pageId) ??
            invalid("a page is missing from the layout.");
          return proposal(
            {
              kind: "page-spec",
              pageId,
              composition: line(fakeLayouts, index),
              // Lettering and panels must match the chosen layout exactly.
              panels: page.panels,
            },
            pageId,
          );
        });
    }
    default:
      return invalid("this operation is not supported.");
  }
}

const fakeBeats = [
  [
    "start",
    "The village lights go out and the friends feel unsure.",
    "تنطفئ أضواء القرية ويشعر الأصدقاء بالحيرة.",
  ],
  [
    "middle",
    "They follow the lantern along the garden path and help each other.",
    "يتبع الأصدقاء الفانوس على درب الحديقة ويساعد بعضهم بعضًا.",
  ],
  [
    "end",
    "The lantern's glow leads everyone safely home.",
    "يقود ضوء الفانوس الجميع إلى البيت بأمان.",
  ],
] as const;
const fakePages = [
  [
    "One evening, every light in the village went out.",
    "في إحدى الأمسيات، انطفأت كل أضواء القرية.",
  ],
  [
    "Only a small paper lantern was still glowing.",
    "بقي فانوس ورقي صغير وحده يضيء.",
  ],
  [
    '"Follow me," said the lantern, "we can go together."',
    "قال الفانوس: «اتبعوني، يمكننا أن نمشي معًا».",
  ],
  [
    "The friends walked past the sleepy sunflowers.",
    "مشى الأصدقاء بجانب زهور عباد الشمس النائمة.",
  ],
  [
    "At the dark bend, they held hands and kept going.",
    "عند المنعطف المظلم، أمسكوا بأيدي بعضهم وتابعوا المسير.",
  ],
  [
    "The lantern glowed a little brighter with every step.",
    "كان الفانوس يضيء أكثر قليلًا مع كل خطوة.",
  ],
  [
    "At last, they saw the warm windows of home.",
    "وأخيرًا، رأوا نوافذ البيت الدافئة.",
  ],
  [
    '"A little light is enough," they smiled, "when we share it."',
    "ابتسموا وقالوا: «قليل من الضوء يكفي حين نتشاركه».",
  ],
] as const;
const fakeCast = [
  ["Nour", "نور"],
  ["Sami", "سامي"],
  ["Lina", "لينا"],
  ["Omar", "عمر"],
] as const;
const fakeCastText = [
  [
    "A curious girl who carries a small paper lantern.",
    "فتاة فضولية تحمل فانوسًا ورقيًا صغيرًا.",
  ],
  [
    "Her careful friend who notices every sound.",
    "صديقها الحذر الذي ينتبه لكل صوت.",
  ],
  [
    "A cheerful neighbour who loves to sing on the way.",
    "جارة مرحة تحب الغناء في الطريق.",
  ],
  [
    "A shy little brother who stays close to the light.",
    "أخ صغير خجول يبقى قريبًا من الضوء.",
  ],
] as const;
const fakePlaces = [
  ["Evening garden", "حديقة المساء"],
  ["Village path", "درب القرية"],
  ["Old stone bridge", "الجسر الحجري القديم"],
  ["Home", "البيت"],
] as const;
const fakePlaceText = [
  [
    "A quiet garden with sunflowers and a winding path.",
    "حديقة هادئة فيها عباد الشمس ودرب متعرج.",
  ],
  [
    "A narrow path between low houses with dark windows.",
    "درب ضيق بين بيوت منخفضة نوافذها مطفأة.",
  ],
  ["A small bridge over a gentle stream.", "جسر صغير فوق جدول هادئ."],
  [
    "A warm house with lit windows at the end of the path.",
    "بيت دافئ بنوافذ مضيئة في نهاية الدرب.",
  ],
] as const;
const fakeLayouts = [
  [
    "Wide scene; the characters small on the left, the lantern glowing on the right.",
    "مشهد واسع؛ الشخصيات صغيرة في جهة، والفانوس يضيء في الجهة الأخرى.",
  ],
  [
    "Close-up of the lantern lighting the friends' faces.",
    "لقطة قريبة للفانوس يضيء وجوه الأصدقاء.",
  ],
  [
    "The path curving across the page, text in the open sky.",
    "الدرب يمتد عبر الصفحة، والنص في السماء المفتوحة.",
  ],
  [
    "Warm home windows at the top; the friends walking toward them.",
    "نوافذ البيت الدافئة في الأعلى، والأصدقاء يمشون نحوها.",
  ],
] as const;

function paginate(request: Request, p: ProductionV2): Content<"book-layout"> {
  const limits = z
    .object({
      canvas: z
        .object({ width: z.number(), height: z.number() })
        .catchall(z.json()),
      direction: z.enum(["ltr", "rtl"]),
      storyPages: z.number().int().nonnegative(),
      includeCover: z.boolean(),
      maxPanelsPerPage: z.number().int().min(1),
    })
    .parse(request.constraints);
  const texts = only(request, "manuscript").units.flatMap((unit) => unit.texts);
  // Only an opening title or credits may appear on the cover, in reading order.
  let opening = 0;
  if (limits.includeCover)
    while (["title", "credit"].includes(texts[opening]?.kind)) opening++;
  const rest = texts.slice(opening);
  if (rest.length && !limits.storyPages) invalid("there is no story page.");
  const pageIds = (role: "cover" | "story") =>
    p.subjects
      .filter((s) => s.kind === "page" && s.pageRole === role)
      .map((s) => s.id);
  const page = (
    role: "cover" | "story",
    number: number,
    selected: typeof texts,
  ) => {
    const pageId = pageIds(role)[number] ?? `test-${role}-${number + 1}`;
    return {
      id: pageId,
      role,
      panels: [
        {
          // Panel ids only need to be unique within this layout. The call's own
          // tag keeps a revised layout different from the one it replaces.
          id: `test-${fingerprint([request.callId, pageId]).slice(0, 16)}`,
          noText: !selected.length,
          lettering: selected.map(({ id: textId, kind, text, speaker }) => ({
            textId,
            kind,
            text,
            start: 0,
            // Ranges count Unicode code points, as the packing step does.
            end: [...text].length,
            ...(speaker === undefined ? {} : { speaker }),
          })),
        },
      ],
    };
  };
  const at = (index: number) =>
    Math.floor((index * rest.length) / (limits.storyPages || 1));
  return {
    kind: "book-layout",
    canvas: limits.canvas,
    direction: limits.direction,
    pages: [
      ...(limits.includeCover
        ? [page("cover", 0, texts.slice(0, opening))]
        : []),
      ...Array.from({ length: limits.storyPages }, (_, index) =>
        page("story", index, rest.slice(at(index), at(index + 1))),
      ),
    ],
  };
}
