import { expect, test } from "bun:test";
import { isOnboardingStage, nextOnboardingStage, onboardingProgress, onboardingSteps, previousOnboardingStage } from "../src/react-app/domains/onboarding/onboarding-steps";

const desktop = { desktop: true, recorder: true };
const noRecorder = { desktop: true, recorder: false };
const web = { desktop: false, recorder: true };

test("sign-in comes first, the app choice decides on the Recorder's setup, and the first project is made last", () => {
  expect(onboardingSteps(desktop)).toEqual(["welcome", "ai", "permissions", "sidebar", "audio", "dictation", "office", "research", "project"]);
  expect(onboardingSteps(noRecorder)).toEqual(["welcome", "ai", "permissions", "sidebar", "office", "research", "project"]);
  // The web has no Recorder and no Word step.
  expect(onboardingSteps(web)).toEqual(["welcome", "ai", "permissions", "sidebar", "research", "project"]);
  expect(onboardingSteps({ desktop: false, recorder: false })).toEqual(onboardingSteps(web));
});

test("each step knows where it stands among this member's steps", () => {
  expect(onboardingProgress("welcome", desktop)).toEqual({ step: 1, total: 9 });
  expect(onboardingProgress("ai", desktop)).toEqual({ step: 2, total: 9 });
  expect(onboardingProgress("audio", desktop)).toEqual({ step: 5, total: 9 });
  expect(onboardingProgress("project", desktop)).toEqual({ step: 9, total: 9 });
  expect(onboardingProgress("office", noRecorder)).toEqual({ step: 5, total: 7 });
  expect(onboardingProgress("project", web)).toEqual({ step: 6, total: 6 });
});

test("the app choice leads into the Recorder's setup only when the Recorder was chosen", () => {
  expect(nextOnboardingStage("sidebar", desktop)).toBe("audio");
  expect(nextOnboardingStage("dictation", desktop)).toBe("office");
  expect(nextOnboardingStage("sidebar", noRecorder)).toBe("office");
  expect(nextOnboardingStage("sidebar", web)).toBe("research");
  expect(nextOnboardingStage("research", desktop)).toBe("project");
  expect(nextOnboardingStage("project", desktop)).toBe("done");
});

test("Back never returns to sign-in or the welcome screen", () => {
  expect(previousOnboardingStage("permissions", desktop)).toBeNull();
  expect(previousOnboardingStage("sidebar", desktop)).toBe("permissions");
  expect(previousOnboardingStage("audio", desktop)).toBe("sidebar");
  expect(previousOnboardingStage("office", noRecorder)).toBe("sidebar");
  expect(previousOnboardingStage("project", web)).toBe("research");
});

test("a stored stage is read only when it is one of the steps", () => {
  expect(isOnboardingStage("project")).toBe(true);
  expect(isOnboardingStage("welcome")).toBe(false);
  expect(isOnboardingStage("done")).toBe(false);
  expect(isOnboardingStage(null)).toBe(false);
});
