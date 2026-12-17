import { expect, test } from "bun:test";
import { isOnboardingStage, nextOnboardingStage, onboardingProgress, onboardingSteps, previousOnboardingStage, resumeOnboardingStage } from "../src/react-app/domains/onboarding/onboarding-steps";

for (const desktop of [true, false]) {
  const flow = { desktop };
  test("first launch ends with an optional project, desktop=" + desktop, () => {
    const stages = onboardingSteps(flow);
    expect(stages).toEqual(["welcome", "ai", "mail", "storage", ...(desktop ? ["office"] : []), "projects"]);
    stages.forEach((stage, index) => {
      expect(onboardingProgress(stage, flow)).toEqual({ step: index + 1, total: stages.length });
      if (stage === "welcome") return;
      expect(nextOnboardingStage(stage, flow)).toBe(stages[index + 1] ?? "done");
      expect(previousOnboardingStage(stage, flow)).toBe(index <= 2 ? null : stages[index - 1]);
      expect(resumeOnboardingStage(stage, flow)).toBe(stage);
    });
  });
}
test("saved profiles never reopen approval or feature setup", () => {
  const flow = { desktop: true };
  for (const stage of ["sidebar", "project", "research", "audio", "dictation", "setup"]) {
    expect(isOnboardingStage(stage)).toBe(false);
    expect(resumeOnboardingStage(stage, flow)).toBe("mail");
  }
  expect(resumeOnboardingStage("done", flow)).toBe("done");
  expect(resumeOnboardingStage("permissions", flow)).toBe("ai");
  expect(resumeOnboardingStage("office", { desktop: false })).toBe("storage");
});
