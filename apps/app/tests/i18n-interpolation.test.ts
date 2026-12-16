import { expect, test } from "bun:test";
import { t } from "../src/i18n";

test("t fills every occurrence of a placeholder", () => {
  const prompt = t("requests.chat_prompt", { id: "req-1", server: "srv-9", lng: "en" });
  expect(prompt).not.toContain("{");
  expect(prompt.split("req-1")).toHaveLength(3);
  expect(prompt.split("srv-9")).toHaveLength(3);
});

test("t inserts values with replacement patterns literally", () => {
  const prompt = t("requests.chat_prompt", { id: "a$&b$1", server: "srv-9", lng: "en" });
  expect(prompt).toContain("requestId a$&b$1 ");
  expect(prompt.split("a$&b$1")).toHaveLength(3);
});
