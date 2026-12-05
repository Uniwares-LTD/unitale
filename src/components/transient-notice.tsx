"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { scheduleToastExpiry } from "@/lib/toast-timing";
import { Notice } from "./page-patterns";

type NoticeProps = ComponentProps<typeof Notice>;

/**
 * Wraps Notice so transient "success" confirmations auto-dismiss after
 * --toast-confirmation-duration (matching toast.confirm), while errors and
 * warnings stay visible. Pass `resetKey` (such as form action state) so
 * repeated saves with the same title re-open the confirmation.
 */
export function TransientNotice({
  resetKey,
  tone = "info",
  title,
  ...rest
}: NoticeProps & { resetKey?: unknown }) {
  const [dismissed, setDismissed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [prev, setPrev] = useState({ resetKey, tone, title });

  if (
    prev.resetKey !== resetKey ||
    prev.tone !== tone ||
    prev.title !== title
  ) {
    setPrev({ resetKey, tone, title });
    setDismissed(false);
  }

  const transient = tone === "success";

  useEffect(() => {
    if (!transient || dismissed) return;
    const duration =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--toast-confirmation-duration")
        .trim() || "6000ms";
    return scheduleToastExpiry(hovered || focused, duration, () =>
      setDismissed(true),
    );
  }, [dismissed, focused, hovered, transient]);

  if (transient && dismissed) return null;

  return (
    <div
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(false);
      }}
    >
      <Notice tone={tone} title={title} {...rest} />
    </div>
  );
}
