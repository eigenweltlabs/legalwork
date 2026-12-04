import { type ReactNode, createContext, useContext, useEffect, useRef, useState } from "react";

// How a control makes itself usable by the member's assistant. A control says
// what it is, what it holds and how to give it a value; the outline (outline.ts)
// finds it in the document by the attribute this hook returns. The assistant
// never clicks through a dropdown or types into a date field: it hands the
// control its value, the way the app's own code would.

export type AgentChoice = { value: string; label: string };

export type AgentControlKind =
  | "text" | "number" | "money" | "date" | "datetime" | "boolean"
  | "choice" | "choices" | "record" | "records" | "list" | "links";

export type AgentControl = {
  kind: AgentControlKind;
  /** What the control holds now, as plain data. */
  value: unknown;
  /** Takes a value as the assistant gives it. Throws an AgentValueError that says what it takes instead. */
  set: (value: unknown) => void;
  /** The control's own label, where it has one (a checkbox); otherwise the Field around it names it. */
  label?: string;
  /** What `value` reads as, where that is more than the value (the name of the chosen record). */
  shown?: string;
  options?: readonly AgentChoice[];
  /** The Back Office object whose records are chosen. */
  object?: string;
  /** A record named like the given text can be created from here. */
  creatable?: boolean;
  multiline?: boolean;
  /** The value is not shown to the assistant (a password). */
  secret?: boolean;
  disabled?: boolean;
  /** Its choices are still being read, or something it started is under way. */
  busy?: boolean;
};

/** The assistant gave a control a value it does not take. The message says what it takes. */
export class AgentValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentValueError";
  }
}

export const AGENT_CONTROL_ATTRIBUTE = "data-lw-control";

type Registered = { readonly current: AgentControl };
const controls = new Map<string, Registered>();
let nextKey = 1;

/** Inside a control that already speaks for everything in it. */
const Claimed = createContext(false);

/** Around the inner controls of a compound one: they do not announce themselves. */
export function AgentClaim({ children }: { children?: ReactNode }) {
  return <Claimed.Provider value={true}>{children}</Claimed.Provider>;
}

/**
 * Announces a control to the assistant. Spread what it returns onto the
 * element that stands for the control in the document.
 */
export function useAgentControl(control: AgentControl): { [AGENT_CONTROL_ATTRIBUTE]?: string } {
  const claimed = useContext(Claimed);
  const [key] = useState(() => `f${nextKey++}`);
  const latest = useRef(control);
  latest.current = control;
  useEffect(() => {
    if (claimed) return;
    controls.set(key, latest);
    return () => {
      controls.delete(key);
    };
  }, [claimed, key]);
  return claimed ? {} : { [AGENT_CONTROL_ATTRIBUTE]: key };
}

/** The control announced under this key, as it is now. */
export function agentControl(key: string): AgentControl | null {
  return controls.get(key)?.current ?? null;
}
