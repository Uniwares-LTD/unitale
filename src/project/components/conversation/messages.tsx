"use client";

import Image from "next/image";
import { useState, type ReactNode } from "react";
import { ArrowDown, Check, ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// Unitale conversation messages (design package: Message & question dock and
// Waiting & message reveal). Agent turns use the static mascot face, which
// identifies the agent decoratively; its name carries the meaning.

const mascot = "/images/unitale-mascot-face.svg";

// `working` bobs and glows at the same size; it is still under reduced motion.
function MascotFace({ working }: { working?: boolean }) {
  return (
    <Image
      data-unitale-mascot={working ? "working" : undefined}
      src={mascot}
      alt=""
      aria-hidden="true"
      width={28}
      height={28}
      className="size-7 shrink-0"
    />
  );
}

/**
 * One agent turn. The same header is the working row while the agent works
 * and the reply's header once it streams in, so the one mascot stays put and
 * the text flows below it. The body reveals with the package's reveal timing,
 * instantly under reduced motion.
 */
export function AgentMessage({
  name,
  working = false,
  children,
}: {
  name: string;
  /** The agent is working on, or still streaming, this turn: the mascot glows. */
  working?: boolean;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <MascotFace working={working} />
        <span className="text-caption text-muted-foreground">
          <bdi>{name}</bdi>
        </span>
      </div>
      <div className="motion-safe:animate-in motion-safe:fade-in motion-safe:duration-(--x-unitale-duration-reveal)">
        {children}
      </div>
    </div>
  );
}

/** The owner's message, aligned to the end edge. Past messages are not editable. */
export function UserMessage({
  author,
  children,
}: {
  author: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-end">
      <span className="mb-1 text-caption text-muted-foreground">{author}</span>
      <div
        data-slot="user-message"
        className="max-w-[min(32rem,85%)] rounded-(--x-unitale-radius-card) bg-muted/60 px-4 py-3 text-body whitespace-pre-line text-foreground [overflow-wrap:anywhere]"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Current-work line under the working agent header. Copy must describe real activity;
 * no percentages. `steps` shows the book's real stages: done ones checked, the
 * current one lit. `storyboard` shows the stage's pictures, finished ones as
 * thumbnails (#64, K6). Everything stays readable when motion is reduced.
 */
export function WaitRow({
  children,
  steps,
  storyboard,
}: {
  children: ReactNode;
  steps?: { label: string; labels: string[]; current: number };
  /** The pictures of the stage being made; omitted for stages without pictures. */
  storyboard?: StoryboardView;
}) {
  return (
    <div className="space-y-4 rounded-(--x-unitale-radius-card) bg-muted/30 px-4 py-4 sm:px-5">
      <p
        data-unitale-activity
        className="min-w-0 text-body font-medium text-foreground"
      >
        {children}
      </p>
      {steps && (
        <ol aria-label={steps.label} className="flex items-start">
          {steps.labels.map((label, index) => {
            const done = index < steps.current;
            const current = index === steps.current;
            return (
              <li
                key={label}
                aria-current={current ? "step" : undefined}
                className="relative flex min-w-0 flex-1 flex-col items-center gap-1.5 text-center"
              >
                {index > 0 && (
                  // Connector from the previous step; logical so RTL mirrors it.
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute end-1/2 top-3.5 h-0.5 w-full -translate-y-1/2",
                      index <= steps.current ? "bg-primary" : "bg-border",
                    )}
                  />
                )}
                <span
                  aria-hidden="true"
                  data-unitale-step={current ? "current" : undefined}
                  className={cn(
                    "relative grid size-7 place-items-center rounded-full border-2",
                    done && "border-primary bg-primary text-primary-foreground",
                    current &&
                      "border-primary bg-card text-primary ring-4 ring-primary/20",
                    !done && !current && "border-border bg-card",
                  )}
                >
                  {done && <Check className="size-4" strokeWidth={3} />}
                  {current && (
                    <span className="size-2.5 rounded-full bg-primary" />
                  )}
                </span>
                <span
                  className={cn(
                    "w-full break-words px-0.5",
                    current
                      ? "text-label font-semibold text-foreground"
                      : done
                        ? "text-caption text-foreground"
                        : "text-caption text-muted-foreground",
                  )}
                >
                  {label}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {storyboard && <StoryboardStrip {...storyboard} />}
    </div>
  );
}

export type StoryboardView = {
  /** Names the list. */
  label: string;
  /** "3 of 5 pictures ready"; it changes only when a picture finishes. */
  summary: string;
  tiles: {
    state: "done" | "current" | "pending";
    /** The finished picture's thumbnail; null shows a quiet frame. */
    src: string | null;
    /** The tile's text alternative: ready, being drawn or waiting. */
    label: string;
  }[];
};

/**
 * One small page-shaped tile per picture of the stage being made: a finished one shows
 * its picture, the one being drawn shimmers, the rest wait as outlines. Fixed size, so
 * nothing shifts; wraps in reading order; the state is also in the text, so it holds
 * without motion or colour.
 */
function StoryboardStrip({ label, summary, tiles }: StoryboardView) {
  return (
    <div className="space-y-2">
      {/* The page's own live region speaks the step line; this text is read in place. */}
      <p className="text-caption text-muted-foreground">{summary}</p>
      <ul aria-label={label} className="flex flex-wrap gap-2">
        {tiles.map((tile, index) => (
          <StoryboardTile key={index} {...tile} />
        ))}
      </ul>
    </div>
  );
}

type StoryboardTileView = StoryboardView["tiles"][number];

/**
 * A finished picture can be looked at while the next is drawn (#251): hover, focus
 * or a tap shows it about twice as big just above the tile (below when there is no
 * room), kept inside the viewport. Escape, leaving or tapping elsewhere hides it.
 */
function StoryboardTile({ state, src, label }: StoryboardTileView) {
  const zoomable = state === "done" && Boolean(src);
  const [zoom, setZoom] = useState<{ below: boolean; shift: number } | null>(
    null,
  );
  const show = (tile: HTMLElement) => {
    const box = tile.getBoundingClientRect();
    const pop = tile.querySelector<HTMLElement>("[data-unitale-tile-zoom]");
    const width = pop?.offsetWidth ?? 0;
    const margin = 8;
    const left = box.left + box.width / 2 - width / 2;
    const fitted = Math.min(
      Math.max(left, margin),
      window.innerWidth - margin - width,
    );
    setZoom({
      below: box.top < (pop?.offsetHeight ?? 0) + margin * 2,
      shift: fitted - left,
    });
  };
  const hide = () => setZoom(null);
  return (
    <li
      aria-current={state === "current" ? "step" : undefined}
      data-unitale-tile={state}
      tabIndex={zoomable ? 0 : undefined}
      onPointerEnter={
        zoomable
          ? (event) => {
              if (event.pointerType === "mouse") show(event.currentTarget);
            }
          : undefined
      }
      onPointerLeave={zoomable ? hide : undefined}
      onFocus={zoomable ? (event) => show(event.currentTarget) : undefined}
      onBlur={zoomable ? hide : undefined}
      onKeyDown={
        zoomable
          ? (event) => {
              if (event.key === "Escape" && zoom) {
                event.stopPropagation();
                hide();
              }
            }
          : undefined
      }
      className={cn(
        "relative aspect-2/3 w-10 shrink-0 rounded-(--x-unitale-radius-media) border sm:w-12",
        state === "done" && "border-border bg-muted",
        state === "current" && "border-primary bg-muted",
        state === "pending" && "border-dashed border-border",
        zoomable &&
          "cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      )}
    >
      <span className="sr-only">{label}</span>
      <span
        className="absolute inset-0 grid place-items-center overflow-hidden rounded-[inherit]"
        data-unitale-art-skeleton={state === "current" ? "" : undefined}
      >
        {state === "done" && (
          <StoryboardPicture
            key={src ?? ""}
            src={src}
            placeholder={
              <Check aria-hidden="true" className="size-4 text-primary" />
            }
          />
        )}
        {state === "current" && (
          // A picture drawn again keeps its accepted one under the shimmer.
          <StoryboardPicture
            key={src ?? ""}
            src={src}
            placeholder={
              <ImageIcon
                aria-hidden="true"
                className="size-5 text-muted-foreground/70"
              />
            }
          />
        )}
      </span>
      {zoomable && src && (
        // Decorative: the tile's own text already names the picture. Physical
        // `left` on purpose: the shift is measured in viewport pixels, so RTL holds.
        <span
          aria-hidden="true"
          data-unitale-tile-zoom=""
          style={
            zoom ? { transform: `translateX(${zoom.shift}px)` } : undefined
          }
          className={cn(
            "pointer-events-none absolute left-1/2 z-20 -ml-12 w-24 overflow-hidden rounded-(--x-unitale-radius-media) border border-border bg-card shadow-lg",
            zoom?.below ? "top-full mt-2" : "bottom-full mb-2",
            zoom
              ? "visible opacity-100 motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-75 motion-safe:duration-150"
              : "invisible opacity-0",
          )}
        >
          <Image
            src={src}
            alt=""
            width={96}
            height={144}
            unoptimized
            loading="lazy"
            decoding="async"
            className="aspect-2/3 w-full object-cover"
          />
        </span>
      )}
    </li>
  );
}

/**
 * A picture fades and settles in once it has loaded; until then, and if it fails, the
 * placeholder shows. A new source starts again (the parent keys it by source).
 */
function StoryboardPicture({
  src,
  placeholder,
}: {
  src: string | null;
  placeholder: ReactNode;
}) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(
    "loading",
  );
  return (
    <>
      {state !== "loaded" && placeholder}
      {src && state !== "failed" && (
        <Image
          src={src}
          alt=""
          width={48}
          height={72}
          unoptimized
          loading="lazy"
          decoding="async"
          onLoad={() => setState("loaded")}
          onError={() => setState("failed")}
          className={cn(
            "absolute inset-0 size-full object-cover",
            state === "loaded"
              ? "motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-90 motion-safe:duration-500"
              : "opacity-0",
          )}
        />
      )}
    </>
  );
}

/** Offered instead of moving a reader who is looking at earlier messages. */
export function NewResponseButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-(--control-touch-sm) rounded-full bg-card text-supporting shadow-none"
      onClick={onClick}
    >
      <ArrowDown aria-hidden="true" />
      {label}
    </Button>
  );
}

/** A Manager-chosen section label in the transcript; it claims no progress. */
export function MilestoneDivider({ label }: { label: string }) {
  return (
    <div
      className="flex items-center gap-3 pt-2"
      role="separator"
      aria-label={label}
    >
      <span className="h-px flex-1 bg-border" />
      <span className="text-label text-muted-foreground">{label}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}
