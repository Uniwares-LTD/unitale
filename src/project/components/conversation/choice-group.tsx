"use client";

import type { ReactNode } from "react";
import { ResultImage } from "@/components/media-fallback";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArtworkViewer, type ArtworkLabels } from "./artwork-viewer";
import { pictureLoader } from "@/project/booklets/picture-sizes";

export type ChoiceOption = {
  id: string;
  label: string;
  /** Optional artwork, e.g. an illustration style sample. */
  image?: { src: string };
  /** Optional mark under the label, e.g. that this option is a test. */
  badge?: ReactNode;
  /** Optional second line under the label. */
  subline?: string;
  /** Spans the whole row, e.g. a gallery's "let the art director choose". */
  wide?: boolean;
};

/**
 * Unitale single and multiple choice (design package: Single & multiple choice;
 * Unibase selection). Choices are a draft shown with aria-pressed until the
 * composer's Send; a single choice holds one option, a tap again clears it. Two
 * columns, the odd last option spans both. Selecting is never approval or
 * payment consent.
 */
export function ChoiceGroup({
  legendId,
  legend,
  lang,
  hint,
  options,
  selected = [],
  onChoose,
  disabled = false,
  artworkLabels,
  compact = false,
  columns,
}: {
  legendId: string;
  legend: string;
  /** Language of the question and options when it differs from the UI. */
  lang?: string;
  /** Short instruction under the legend, e.g. that several may be chosen. */
  hint?: string;
  options: readonly ChoiceOption[];
  selected?: readonly string[];
  /** Toggle this option in the draft (single keeps at most one). */
  onChoose: (id: string) => void;
  disabled?: boolean;
  artworkLabels?: ArtworkLabels;
  compact?: boolean;
  /** Fixed columns at every width, e.g. 3 for a 3x3 style gallery. */
  columns?: 3;
}) {
  const media = options.some((option) => option.image);
  return (
    <fieldset
      disabled={disabled}
      aria-describedby={hint && !compact ? `${legendId}-hint` : undefined}
      className="min-w-0"
    >
      {/* Full width, so the question's own direction aligns it (a shrunk
          legend sits at the fieldset's start edge instead). */}
      <legend
        id={legendId}
        dir="auto"
        lang={lang}
        className="mb-2 w-full text-body font-semibold"
      >
        {legend}
      </legend>
      {hint && !compact && (
        <p
          id={`${legendId}-hint`}
          className="-mt-1 mb-2 text-supporting text-muted-foreground"
        >
          {hint}
        </p>
      )}
      {options.length > 0 && !compact && (
        <div
          className={cn(
            "grid gap-2",
            columns === 3
              ? "grid-cols-3"
              : media
                ? "grid-cols-2 sm:grid-cols-3"
                : "grid-cols-2 [&>*:last-child:nth-child(odd)]:col-span-2",
          )}
        >
          {options.map((option) => {
            const pressed = selected.includes(option.id);
            const control = (
              <Button
                type="button"
                variant={pressed ? "default" : "outline"}
                aria-pressed={pressed}
                onClick={() => onChoose(option.id)}
                className={cn(
                  "h-auto min-h-(--control-touch-sm) rounded-(--x-unitale-radius-card) shadow-none whitespace-normal text-body",
                  !pressed && "bg-muted/20 hover:bg-muted/40",
                  option.image
                    ? "w-full flex-col items-stretch gap-0 overflow-hidden p-0 text-start"
                    : "px-4 py-2.5",
                  option.subline && "flex-col items-start gap-0.5 text-start",
                )}
              >
                {option.image && (
                  <ResultImage
                    loader={pictureLoader}
                    src={option.image.src}
                    alt=""
                    width={240}
                    height={240}
                    className="aspect-square w-full object-cover"
                  />
                )}
                <bdi
                  lang={lang}
                  className={cn(
                    option.image &&
                      (columns ? "px-2 py-1.5 text-supporting" : "px-3 py-2"),
                  )}
                >
                  {option.label}
                </bdi>
                {option.subline && (
                  <span
                    lang={lang}
                    className={cn(
                      "text-supporting font-normal",
                      !pressed && "text-muted-foreground",
                    )}
                  >
                    {option.subline}
                  </span>
                )}
                {option.badge && (
                  <span className="px-3 pb-2">{option.badge}</span>
                )}
              </Button>
            );
            return (
              <div
                key={option.id}
                className={cn(
                  "grid min-w-0",
                  option.image && "relative",
                  option.wide && "col-span-full",
                )}
              >
                {control}
                {option.image && artworkLabels && (
                  <ArtworkViewer
                    image={{
                      src: option.image.src,
                      alt: option.label,
                      width: 640,
                      height: 640,
                    }}
                    labels={artworkLabels}
                    iconOnly
                    className={
                      columns
                        ? // Small tiles: the full touch target stays, drawn as a
                          // small corner chip so it does not hide the sample.
                          "absolute end-0 top-0 border-0 bg-transparent shadow-none hover:bg-transparent aria-expanded:bg-transparent dark:bg-transparent dark:hover:bg-transparent [&_svg]:size-6 [&_svg]:rounded-md [&_svg]:bg-background/85 [&_svg]:p-1"
                        : "absolute end-2 top-2 bg-background"
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}
