import { Tooltip } from "@base-ui/react/tooltip";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { MEMBER_ONLY_ATTRIBUTE } from "./agent/outline";
import { Button } from "./components/controls";
import { Dialog } from "./components/overlay";
import { useStrings } from "./i18n";
import { getConfirms, subscribeConfirms } from "./sdk/ui";

/** The dialog behind ui.confirm(): one question at a time, in the order they were asked. */
function ConfirmHost() {
  const t = useStrings();
  const current = useSyncExternalStore(subscribeConfirms, getConfirms, getConfirms)[0];
  // The answered question stays on screen while its dialog closes.
  const [shown, setShown] = useState(current);
  if (current && current !== shown) setShown(current);
  if (!shown) return null;
  const { options, answer } = shown;
  return (
    <Dialog open={current === shown} onOpenChange={(open) => !open && answer(false)} title={options.title} description={options.description} size="sm"
      // A question to the member: the assistant using the app sees it, and leaves the answer to them.
      footer={<div {...{ [MEMBER_ONLY_ATTRIBUTE]: "" }} className="contents">
        <Button variant="outline" onClick={() => answer(false)}>{t.cancel}</Button>
        <Button variant={options.destructive ? "destructive" : "default"} onClick={() => answer(true)}>{options.confirmLabel ?? t.confirm}</Button>
      </div>} />
  );
}

/** What every app is rendered inside. */
export function KitProviders({ children }: { children?: ReactNode }) {
  return (
    <Tooltip.Provider delay={400}>
      {children}
      <ConfirmHost />
    </Tooltip.Provider>
  );
}
