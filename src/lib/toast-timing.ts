export function scheduleToastExpiry(
  paused: boolean,
  duration: string,
  expire: () => void,
) {
  // Production CSS minification rewrites 6000ms as 6s, so accept both units.
  const [, value, unit] =
    duration.trim().match(/^(\d+(?:\.\d+)?)(ms|s)$/) ?? [];
  const milliseconds = Number(value) * (unit === "s" ? 1000 : 1);
  if (paused || !Number.isFinite(milliseconds) || milliseconds <= 0) return;
  const timer = setTimeout(expire, milliseconds);
  return () => clearTimeout(timer);
}
