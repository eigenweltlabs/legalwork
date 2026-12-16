/** Only account and connection setup belongs to the first launch. */
const STAGES = ["ai", "mail", "storage", "office"] as const;
export type OnboardingStage = typeof STAGES[number];
export type OnboardingProgress = { step: number; total: number };
type Flow = { desktop: boolean };

export function isOnboardingStage(value: unknown): value is OnboardingStage {
  return STAGES.some(stage => stage === value);
}

/** Resume older installations without sending anyone back to a retired screen. */
export function resumeOnboardingStage(saved: unknown, flow: Flow): OnboardingStage | "done" {
  if (saved === "done") return "done";
  if (saved === "office" && !flow.desktop) return "storage";
  if (isOnboardingStage(saved)) return saved;
  return saved === "permissions" ? "ai" : "mail";
}

export function onboardingSteps({ desktop }: Flow): Array<"welcome" | OnboardingStage> {
  return ["welcome", ...STAGES.filter(stage => desktop || stage !== "office")];
}

export function onboardingProgress(stage: "welcome" | OnboardingStage, flow: Flow): OnboardingProgress {
  const steps = onboardingSteps(flow);
  return { step: steps.indexOf(stage) + 1, total: steps.length };
}

export function nextOnboardingStage(stage: OnboardingStage, flow: Flow): OnboardingStage | "done" {
  const steps = onboardingSteps(flow);
  const index = steps.indexOf(stage);
  const next = index < 0 ? undefined : steps[index + 1];
  return next === undefined || next === "welcome" ? "done" : next;
}

export function previousOnboardingStage(stage: OnboardingStage, flow: Flow): OnboardingStage | null {
  const steps = onboardingSteps(flow);
  const previous = steps[steps.indexOf(stage) - 1];
  return previous === undefined || previous === "welcome" || previous === "ai" ? null : previous;
}
