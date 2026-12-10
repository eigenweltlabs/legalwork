/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantIdentity } from "../src/react-app/domains/session/sidebar/assistant-identity";
import { AssistantAvatar, AssistantAvatarPicker } from "../src/react-app/domains/session/sidebar/assistant-appearance";
import { SettingsTabIcon } from "../src/react-app/domains/settings/shell/settings-page";
import { AssistantAvatarIconSchema, AssistantProfileSchema, DEFAULT_ASSISTANT_PROFILE } from "@legalwork/types/main-assistant";

test("animated avatars provide a still-image source for reduced motion", () => {
  const working = renderToStaticMarkup(<AssistantAvatar icon="cat" motion="thinking" />);
  expect(working).toContain("cat-thinking.webp");
  expect(working).toContain('media="(prefers-reduced-motion: reduce)"');
  expect(working).toContain("cat-idle.png");
  const idle = renderToStaticMarkup(<AssistantAvatar icon="cat" motion="idle" />);
  expect(idle).toContain("cat-idle.png");
  expect(idle).not.toContain("cat-thinking.webp");
});

test("sidebar animals stay static while the flower and the circles stay still during activity", () => {
  const sidebar = renderToStaticMarkup(<AssistantAvatar icon="cat" />);
  expect(sidebar).not.toContain("thinking.webp");
  expect(sidebar).not.toContain("<picture");
  const flower = renderToStaticMarkup(<AssistantAvatar icon="flower" motion="thinking" />);
  expect(flower).toContain("flower.png");
  expect(flower).not.toContain("<svg");
  expect(flower).not.toContain("<picture");
  expect(flower).not.toContain("scale-125");
  expect(renderToStaticMarkup(<AssistantAvatar />)).toBe(flower);
  const circles = renderToStaticMarkup(<AssistantAvatar icon="dot" motion="thinking" />);
  expect(circles).toContain("circles.svg");
  expect(circles).not.toContain("<picture");
  expect(circles).not.toContain("scale-125");
});

test("the Assistant tab shows the selected avatar in Settings", () => {
  expect(renderToStaticMarkup(<SettingsTabIcon tab="assistant" assistantIcon="bird" />)).toContain("bird.png");
  expect(renderToStaticMarkup(<SettingsTabIcon tab="assistant" />)).toContain("flower.png");
});

test("the picker offers the flower, then the circles, and preserves legacy profile names and animal choices", () => {
  expect(DEFAULT_ASSISTANT_PROFILE).toEqual({ name: null, icon: "flower" });
  expect(AssistantAvatarIconSchema.options).toHaveLength(11);
  expect(AssistantAvatarIconSchema.options[0]).toBe("flower");
  expect(AssistantAvatarIconSchema.options[1]).toBe("dot");
  expect(AssistantProfileSchema.parse({ name: "Johannes", icon: "dot" })).toEqual({ name: "Johannes", icon: "dot" });
  const selectedCircles = renderToStaticMarkup(<AssistantAvatarPicker compact selected="dot" onSelect={() => {}} />);
  expect(selectedCircles).toMatch(/aria-label="Concentric circles"[^>]*aria-pressed="true"/);
  expect(selectedCircles).toMatch(/aria-label="LegalWork flower"[^>]*aria-pressed="false"/);
  const selectedLegacy = renderToStaticMarkup(<AssistantAvatarPicker compact selected="panda" onSelect={() => {}} />);
  expect(selectedLegacy).toBe(renderToStaticMarkup(<AssistantAvatarPicker compact selected="bear" onSelect={() => {}} />));
  const animal = renderToStaticMarkup(<AssistantAvatar icon="bird" />);
  expect(animal).toContain("bird.png");
  expect(animal).not.toContain("flower.png");
});

test("the top Assistant avatar loops while idle as well as while working", () => {
  const html = renderToStaticMarkup(<AssistantIdentity workspaceId="fixture" sessionId="idle" profile={{ name: "Johann", icon: "cat" }} />);
  expect(html).toContain("cat-thinking.webp");
  expect(html).toContain('media="(prefers-reduced-motion: reduce)"');
});
