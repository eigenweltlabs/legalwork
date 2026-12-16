import type { ReactNode } from "react";

/** A relationship owned by another record or by storage, displayed in the same grid as editable values. */
export function LinkedProperty({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="bo-property bo-linked-property" role="group" aria-label={label}>
      <label>{icon}{label}</label>
      <div className="bo-property-value">{children}</div>
    </div>
  );
}
