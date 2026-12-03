"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

export const PAGE_TURN_MS = 1100;

type Point = { x: number; y: number };

/**
 * A page turned by its bottom corner, the way a thumb turns a paper page: the
 * corner curls up first, then the fold sweeps to the spine and the back of the
 * page lands on the other side. Purely decorative; the reader swaps the real
 * pages underneath. It works in "page space": x is the distance from the spine
 * on the turning side, y runs down, the page is W by H.
 */
export function PageCurl({
  side,
  front,
  back,
}: {
  /** Screen side of the page being turned. */
  side: "left" | "right";
  /** The page being lifted. */
  front: ReactNode;
  /** The page printed on its back, which lands on the other side. */
  back: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const frontEl = useRef<HTMLDivElement>(null);
  const castEl = useRef<HTMLDivElement>(null);
  const flapEl = useRef<HTMLDivElement>(null);
  const flapClip = useRef<HTMLDivElement>(null);
  const frontShade = useRef<HTMLDivElement>(null);
  const castShade = useRef<HTMLDivElement>(null);
  const flapShade = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const box = root.current;
    if (!box) return;
    const W = box.clientWidth / 2;
    const H = box.clientHeight;
    const s = side === "right" ? 1 : -1;
    // Page space to each element's own coordinates (x mirrors on one side).
    const mirror = (p: Point) => ({ x: W - p.x, y: p.y });
    const toFront = (p: Point) => (s > 0 ? p : mirror(p));
    const toBack = (p: Point) => (s > 0 ? mirror(p) : p);
    const flipDir = (v: Point, flip: boolean) =>
      flip ? { x: -v.x, y: v.y } : v;
    const rect: Point[] = [
      { x: 0, y: 0 },
      { x: W, y: 0 },
      { x: W, y: H },
      { x: 0, y: H },
    ];
    const poly = (points: Point[]) =>
      points.length < 3
        ? "polygon(0 0, 0 0, 0 0)"
        : `polygon(${points.map((p) => `${p.x}px ${p.y}px`).join(",")})`;
    // Keep the part of the page where sign * (p - m)·n >= 0.
    const cut = (m: Point, n: Point, sign: number) => {
      const side = (p: Point) => sign * ((p.x - m.x) * n.x + (p.y - m.y) * n.y);
      const out: Point[] = [];
      rect.forEach((a, i) => {
        const b = rect[(i + 1) % rect.length];
        const da = side(a);
        const db = side(b);
        if (da >= 0) out.push(a);
        if (da * db < 0) {
          const t = da / (da - db);
          out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        }
      });
      return out;
    };
    // A long strip on one side of the fold, shaded from the fold outwards.
    const shade = (
      el: HTMLDivElement | null,
      a: Point,
      b: Point,
      inward: Point,
      width: number,
    ) => {
      if (!el) return;
      let theta = Math.atan2(b.y - a.y, b.x - a.x);
      if (-Math.sin(theta) * inward.x + Math.cos(theta) * inward.y < 0) {
        [a, b] = [b, a];
        theta = Math.atan2(b.y - a.y, b.x - a.x);
      }
      el.style.left = `${a.x}px`;
      el.style.top = `${a.y}px`;
      el.style.width = `${Math.hypot(b.x - a.x, b.y - a.y)}px`;
      el.style.height = `${Math.max(width, 1)}px`;
      el.style.transform = `rotate(${theta}rad)`;
    };

    const corner = { x: W, y: H };
    let frame = 0;
    const start = performance.now();
    const draw = (now: number) => {
      const t = Math.min((now - start) / PAGE_TURN_MS, 1);
      // Slow lift, quicker sweep, gentle landing.
      const e = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
      const phi = Math.PI * e;
      // The thumb pulls the corner on an arc that stays within the page's
      // reach from the spine, so the paper never stretches.
      const thumb = { x: W * Math.cos(phi), y: H - 0.32 * W * Math.sin(phi) };
      const n = { x: corner.x - thumb.x, y: corner.y - thumb.y };
      const len = Math.hypot(n.x, n.y);
      const lifted = len > 0.5;
      const u = lifted ? { x: n.x / len, y: n.y / len } : { x: 1, y: 0 };
      const m = { x: (corner.x + thumb.x) / 2, y: (corner.y + thumb.y) / 2 };
      const flat = lifted ? cut(m, u, -1) : rect;
      const curled = lifted ? cut(m, u, 1) : [];
      const reflect = (p: Point) => {
        const d = 2 * ((p.x - m.x) * u.x + (p.y - m.y) * u.y);
        return { x: p.x - d * u.x, y: p.y - d * u.y };
      };
      const fold = { x: -u.y, y: u.x };
      const far = 3 * (W + H);
      const fa = { x: m.x - fold.x * far, y: m.y - fold.y * far };
      const fb = { x: m.x + fold.x * far, y: m.y + fold.y * far };
      const depth = Math.sin(phi);

      // The page still lying flat, and the shadow the curl casts on the page it uncovers.
      if (frontEl.current)
        frontEl.current.style.clipPath = poly(flat.map(toFront));
      if (castEl.current)
        castEl.current.style.clipPath = poly(curled.map(toFront));
      const neg = { x: -u.x, y: -u.y };
      shade(
        frontShade.current,
        toFront(fa),
        toFront(fb),
        flipDir(neg, s < 0),
        0.08 * W,
      );
      shade(
        castShade.current,
        toFront(fa),
        toFront(fb),
        flipDir(u, s < 0),
        0.35 * W * depth + 8,
      );

      // The back of the curled part, mirrored over the fold onto the screen.
      const map = (p: Point) => {
        const r = reflect(toBack(p));
        return { x: s * r.x, y: r.y };
      };
      const o = map({ x: 0, y: 0 });
      const ax = map({ x: 1, y: 0 });
      const ay = map({ x: 0, y: 1 });
      if (flapEl.current) {
        flapEl.current.style.visibility = lifted ? "visible" : "hidden";
        flapEl.current.style.transform = `matrix(${ax.x - o.x},${ax.y - o.y},${ay.x - o.x},${ay.y - o.y},${o.x},${o.y})`;
      }
      if (flapClip.current)
        flapClip.current.style.clipPath = poly(curled.map(toBack));
      shade(
        flapShade.current,
        toBack(fa),
        toBack(fb),
        flipDir(u, s > 0),
        0.3 * W,
      );

      if (t < 1) frame = requestAnimationFrame(draw);
    };
    draw(start);
    return () => cancelAnimationFrame(frame);
  }, [side]);

  const half = side === "right" ? { right: 0 } : { left: 0 };
  const strip = "pointer-events-none absolute origin-top-left";
  return (
    <div
      ref={root}
      aria-hidden="true"
      inert
      data-unitale-curl
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      <div
        ref={frontEl}
        className="absolute inset-y-0 w-1/2 overflow-hidden"
        style={half}
      >
        {front}
        <div
          ref={frontShade}
          data-unitale-curl-shade="front"
          className={strip}
        />
      </div>
      <div
        ref={castEl}
        className="absolute inset-y-0 w-1/2 overflow-hidden"
        style={half}
      >
        <div ref={castShade} data-unitale-curl-shade="cast" className={strip} />
      </div>
      <div
        ref={flapEl}
        data-unitale-curl-flap
        className="absolute top-0 h-full w-1/2 origin-top-left"
        style={{ left: "50%", visibility: "hidden" }}
      >
        <div ref={flapClip} className="absolute inset-0 overflow-hidden">
          {back}
          <div
            ref={flapShade}
            data-unitale-curl-shade="flap"
            className={strip}
          />
        </div>
      </div>
    </div>
  );
}
