"use client";

import { useFormatter, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MilestoneDivider } from "@/project/components/conversation/messages";
import {
  ArtworkViewer,
  type ArtworkLabels,
} from "@/project/components/conversation/artwork-viewer";
import { wordGroups } from "@/project/components/conversation/prose-reveal";
import { TestBadge } from "../test-badge";
import { sizedPictureUrl, type PictureWidth } from "../picture-sizes";
import type {
  BookletReply,
  BookletTurn,
  BookletTurnPart,
} from "../turn-contract";
import { turnQuestions } from "../turn-contract";
import {
  galleryDirector,
  galleryDirectorCopy,
  galleryLanguage,
  galleryPicture,
  styleGallery,
} from "../style-gallery";

// A width asks for a stored smaller copy (strips, covers); none is the original.
// The admin read-only view passes its own route base (#228).
export const assetUrl = (
  productionId: string,
  assetId: string,
  width?: PictureWidth,
  base = "/api/booklets",
) =>
  sizedPictureUrl(
    `${base}/${encodeURIComponent(productionId)}/assets/${encodeURIComponent(assetId)}`,
    width,
  );

const prose = "text-body whitespace-pre-line [overflow-wrap:anywhere]";
const reviewCard = "gap-3 bg-muted/20 shadow-none ring-0";
// The role's weight replaces CardTitle's own font-medium.
const cardTitle =
  "font-heading text-card-title font-(number:--text-card-title--font-weight)";

export function useBookArtworkLabels(): ArtworkLabels {
  const t = useTranslations("ui");
  return {
    open: t("mb04fcdfc3287"),
    zoomIn: t("m0e47f09a748f"),
    zoomOut: t("mbc7b631a689b"),
  };
}

/** The gallery's answers in the book's language: the director first, then each
 * style with its ready-made sample (issue 257). */
export function galleryOptions(language: string) {
  const lang = galleryLanguage(language);
  return [
    { id: galleryDirector, ...galleryDirectorCopy[lang], wide: true },
    ...styleGallery.map((style) => ({
      id: style.id,
      label: style.label[lang],
      image: { src: galleryPicture(style.id) },
    })),
  ];
}

// Parts render in the history in the Manager's order. The one interactive part
// (question, styles, gallery or approval) is answered in the dock; its prompt also stays
// in the history so a question-only turn never shows an empty agent row.
export function TurnParts({
  productionId,
  canvas,
  turn,
  revealCount,
  lang,
  simulatedParts,
  assetBase,
}: {
  productionId: string;
  /** Picture route base; the owner's route when absent. */
  assetBase?: string;
  /** The book's picture size: a picture keeps its place before it loads. */
  canvas?: { width: number; height: number } | null;
  turn: BookletTurn;
  /** Revision and picture IDs the server marked as simulated. */
  simulatedParts: readonly string[];
  revealCount?: number;
  /** The book's language, so screen readers voice the agent text in it. */
  lang?: string;
}) {
  const artwork = useBookArtworkLabels();
  let remaining = revealCount;
  const rendered: ReactNode[] = [];
  for (const [index, part] of turn.parts.entries()) {
    if (part.type === "prose" && remaining !== undefined) {
      const groups = wordGroups(part.text);
      const visible = groups.slice(0, remaining).join("");
      remaining = Math.max(0, remaining - groups.length);
      if (visible)
        rendered.push(
          <p key={index} dir="auto" aria-hidden="true" className={prose}>
            {visible}
          </p>,
        );
      continue;
    }
    rendered.push(
      <Part
        key={index}
        productionId={productionId}
        assetBase={assetBase}
        canvas={canvas}
        part={part}
        artwork={artwork}
        simulated={
          ("target" in part &&
            simulatedParts.includes(part.target.revisionId)) ||
          ("assetId" in part &&
            part.assetId !== null &&
            simulatedParts.includes(part.assetId))
        }
      />,
    );
  }
  return (
    <div lang={lang} className="space-y-4">
      {rendered}
    </div>
  );
}

function Part({
  productionId,
  assetBase,
  canvas,
  part,
  artwork,
  simulated,
}: {
  productionId: string;
  assetBase?: string;
  canvas?: { width: number; height: number } | null;
  part: BookletTurnPart;
  artwork: ArtworkLabels;
  simulated: boolean;
}) {
  const badge = simulated && <TestBadge />;
  switch (part.type) {
    case "prose":
      return (
        <p dir="auto" className={prose}>
          {part.text}
        </p>
      );
    case "milestone":
      return <MilestoneDivider label={part.label} />;
    case "overview":
      return (
        <Card className={reviewCard}>
          <CardHeader>
            {badge}
            <CardTitle dir="auto" className={cardTitle}>
              {part.title}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
              {part.facts.map((fact, index) => (
                <div key={index} className="contents">
                  <dt dir="auto" className="text-body text-muted-foreground">
                    {fact.label}
                  </dt>
                  <dd dir="auto" className="text-body [overflow-wrap:anywhere]">
                    <ReplyValue value={fact.value} />
                  </dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
      );
    case "synopsis":
      return (
        <Card className={reviewCard}>
          <CardHeader>
            {badge}
            <CardTitle dir="auto" className={cardTitle}>
              {part.title}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p dir="auto" className={prose}>
              {part.body}
            </p>
          </CardContent>
        </Card>
      );
    case "character":
    case "location":
      return (
        <Card className={reviewCard}>
          <CardContent className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            {part.assetId && (
              <ArtworkViewer
                image={{
                  src: assetUrl(
                    productionId,
                    part.assetId,
                    undefined,
                    assetBase,
                  ),
                  alt: part.name,
                  width: 320,
                  height: 320,
                }}
                labels={artwork}
              />
            )}
            <div className={part.assetId ? undefined : "sm:col-span-2"}>
              {badge}
              <CardTitle dir="auto" className={cardTitle}>
                {part.name}
              </CardTitle>
              <p dir="auto" className={`mt-2 ${prose}`}>
                {part.description}
              </p>
            </div>
          </CardContent>
        </Card>
      );
    case "image":
      return (
        <div className="space-y-2">
          {badge}
          <ArtworkViewer
            image={{
              src: assetUrl(productionId, part.assetId, undefined, assetBase),
              alt: part.alt,
              width: canvas?.width ?? 640,
              height: canvas?.height ?? 640,
            }}
            labels={artwork}
            className="mx-auto w-full [&_img]:max-h-[65svh]"
          />
        </div>
      );
    case "question":
    case "styles":
    case "gallery":
      return (
        <p dir="auto" className={`${prose} font-medium`}>
          {part.prompt}
        </p>
      );
    case "approval":
      return null;
  }
}

/** The owner's reply as shown in the history (labels, not option IDs). */
export function ReplyText({
  turn,
  reply,
  language,
}: {
  turn: BookletTurn;
  reply: BookletReply;
  /** The book's language, for app-supplied answers such as the gallery's. */
  language: string;
}) {
  const t = useTranslations("ui");
  const interactive = turn.parts.find(
    (p) =>
      p.type === "question" ||
      p.type === "styles" ||
      p.type === "gallery" ||
      p.type === "approval",
  );
  // Manager content inside a translated sentence keeps its own direction.
  const subject =
    "\u2068" +
    (interactive?.type === "approval" ? interactive.subject : "") +
    "\u2069";
  if (reply.kind === "approve") return t("mcbb451a07423", { subject });
  if (reply.kind === "changes")
    return (
      <>
        <span className="mb-1 block text-caption text-muted-foreground">
          {t("mf63615fc3c6f", { subject })}
        </span>
        <ReplyValue value={reply.text} />
      </>
    );
  if (reply.kind === "answers") {
    // Questions asked together: each sent answer under its question.
    const asks = turnQuestions(turn);
    return (
      <span className="block space-y-2">
        {reply.items.map((item) => {
          const question = asks.find((q) => q.id === item.partId);
          return (
            <span key={item.partId} className="block">
              <span
                dir="auto"
                className="mb-1 block text-caption text-muted-foreground"
              >
                {question?.prompt}
              </span>
              <AnswerText
                options={question?.options ?? []}
                reply={item.reply}
              />
            </span>
          );
        })}
      </span>
    );
  }
  const options =
    interactive?.type === "question" || interactive?.type === "styles"
      ? interactive.options
      : interactive?.type === "gallery"
        ? galleryOptions(language)
        : [];
  return <AnswerText options={options} reply={reply} />;
}

/** One answer: the chosen labels, then any typed text. */
function AnswerText({
  options,
  reply,
}: {
  options: { id: string; label: string }[];
  reply: { choices: string[]; text: string };
}) {
  const format = useFormatter();
  // Locale list formatting; labels are Manager content, never joined by hand.
  // Typed text goes on its own line so a list word ("و", "and") never joins
  // two answers in different scripts.
  const chosen = reply.choices.map(
    (id) => options.find((o) => o.id === id)?.label ?? id,
  );
  return (
    <>
      {chosen.length > 0 &&
        format.list(
          chosen.map((value, index) => (
            <ReplyValue key={index} value={value} />
          )),
          { type: "unit" },
        )}
      {reply.text && (
        <ReplyValue
          value={reply.text}
          className={chosen.length > 0 ? "mt-1 block" : undefined}
        />
      )}
    </>
  );
}

/** Keep each answer independent of the surrounding sentence and numeric ranges LTR. */
function ReplyValue({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  return (
    <bdi className={className}>
      {value.split(/(\p{N}+(?:\s*[-–—]\s*\p{N}+)+)/u).map((part, index) =>
        index % 2 ? (
          <bdi key={index} dir="ltr">
            {part}
          </bdi>
        ) : (
          part
        ),
      )}
    </bdi>
  );
}
