/**
 * The order of the setup a new member goes through, in one place so every
 * step draws the same progress. The welcome screen starts it; the member signs
 * in before anything needs an account; the apps they choose decide whether the
 * Recorder's setup follows; the first project is made last, so LegalWork
 * opens in it.
 */

/** A step shown in the session window; the welcome screen comes before them. */
export type OnboardingStage = "ai" | "permissions" | "sidebar" | "audio" | "dictation" | "office" | "research" | "project";

export type OnboardingProgress = { step: number; total: number };

const STAGES: readonly string[] = ["ai", "permissions", "sidebar", "audio", "dictation", "office", "research", "project"] satisfies OnboardingStage[];

export function isOnboardingStage(value: unknown): value is OnboardingStage {
  return typeof value === "string" && STAGES.includes(value);
}

/**
 * Every step for this member, the welcome screen first. The Recorder's two
 * steps and the Word step are on the desktop only, and the Recorder's only
 * when the member chose that app.
 */
export function onboardingSteps({ desktop, recorder }: { desktop: boolean; recorder: boolean }): Array<"welcome" | OnboardingStage> {
  return [
    "welcome", "ai", "permissions", "sidebar",
    ...(desktop && recorder ? ["audio", "dictation"] as const : []),
    ...(desktop ? ["office"] as const : []),
    "research", "project",
  ];
}

/** Where a step stands among this member's steps. */
export function onboardingProgress(stage: "welcome" | OnboardingStage, options: { desktop: boolean; recorder: boolean }): OnboardingProgress {
  const steps = onboardingSteps(options);
  return { step: steps.indexOf(stage) + 1, total: steps.length };
}

/** The step after `stage` for this member, or "done" after the project. */
export function nextOnboardingStage(stage: OnboardingStage, options: { desktop: boolean; recorder: boolean }): OnboardingStage | "done" {
  const steps = onboardingSteps(options);
  const next = steps[steps.indexOf(stage) + 1];
  return next === undefined || next === "welcome" ? "done" : next;
}

/** The step before `stage`, where going back makes sense: not to sign-in, which moves on by itself. */
export function previousOnboardingStage(stage: OnboardingStage, options: { desktop: boolean; recorder: boolean }): OnboardingStage | null {
  const steps = onboardingSteps(options);
  const previous = steps[steps.indexOf(stage) - 1];
  return previous === undefined || previous === "welcome" || previous === "ai" ? null : previous;
}
