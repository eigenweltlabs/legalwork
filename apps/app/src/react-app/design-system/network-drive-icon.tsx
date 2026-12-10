import { useId, type ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** A drive on the network, in the folder asset's colours: a drive box with a globe on its front. */
export function NetworkDriveIcon({ empty = false, className, ...props }: Omit<ComponentProps<"svg">, "children"> & { empty?: boolean }) {
  const id = useId();
  return (
    <svg data-empty={empty || undefined} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false" className={cn("lw-folder-icon size-5 shrink-0", className)} {...props}>
      <defs>
        <linearGradient id={`${id}-top`} x1="12" y1="5.5" x2="12" y2="10" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--lw-surface)" />
          <stop offset="1" stopColor="var(--lw-asset-front)" />
        </linearGradient>
        <linearGradient id={`${id}-front`} x1="12" y1="9.5" x2="12" y2="19" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--lw-asset-front)" />
          <stop offset="1" stopColor="var(--lw-asset-back)" />
        </linearGradient>
      </defs>
      <path d="M5.6 5.8h12.8a1 1 0 0 1 .86.5L21 9.5H3l1.74-3.2a1 1 0 0 1 .86-.5Z" fill={`url(#${id}-top)`} stroke="var(--lw-asset-edge)" strokeWidth=".8" strokeLinejoin="round" />
      <rect x="3" y="9.5" width="18" height="9.5" rx="1.8" fill={`url(#${id}-front)`} stroke="var(--lw-asset-edge)" strokeWidth=".8" />
      <path d="M4.2 10.6h15.6" stroke="var(--lw-glass-highlight)" strokeLinecap="round" />
      <circle cx="6.3" cy="15.4" r=".75" fill="var(--lw-asset-edge)" />
      <g stroke="var(--lw-asset-edge)" strokeWidth=".8">
        <circle cx="16" cy="14.25" r="2.75" fill="var(--lw-surface)" />
        <ellipse cx="16" cy="14.25" rx="1.15" ry="2.75" />
        <path d="M13.25 14.25h5.5" />
      </g>
    </svg>
  );
}
