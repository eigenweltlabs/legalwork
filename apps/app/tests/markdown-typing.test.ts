import { expect, test } from "bun:test";
import { createTypingReporter } from "../src/react-app/domains/session/artifacts/markdown-typing-reporter";
import { requiresMarkdownSource } from "../src/react-app/domains/session/artifacts/markdown-document-sync";
import { wikiPageHeading } from "../src/react-app/domains/wiki/wiki-page-heading";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("typing is reported once per pause, with the latest text", async () => {
  const reported: string[] = [];
  const reporter = createTypingReporter<string>({ delay: 40, report: text => reported.push(text) });
  let text = "";
  for (const key of "perf typing") { text += key; reporter.edited(text, true); }
  expect(reported).toEqual([]);
  await pause(80);
  expect(reported).toEqual(["perf typing"]);
});

test("what was typed right before the tab closes is reported when the owner asks, and only once", async () => {
  const saved: string[] = [];
  const reporter = createTypingReporter<string>({ delay: 10_000, report: text => saved.push(text) });
  reporter.edited("Draft", true);
  reporter.edited("Draft, last key", true);
  // Closing the tab asks whether the document is dirty, which takes the held edit first.
  reporter.flush();
  expect(saved).toEqual(["Draft, last key"]);
  reporter.flush();
  await pause(20);
  expect(saved).toEqual(["Draft, last key"]);
});

test("an edit that must not wait (a loaded text) is reported at once and replaces a held one", () => {
  const reported: string[] = [];
  const reporter = createTypingReporter<string>({ delay: 10_000, report: text => reported.push(text) });
  reporter.edited("typed", true);
  reporter.edited("loaded", false);
  expect(reported).toEqual(["loaded"]);
});

test("checking a document for source-only syntax lexes it once per text", () => {
  const big = "# Notes\n\n" + "A paragraph of synthetic text.\n\n".repeat(2_000);
  const started = performance.now();
  expect(requiresMarkdownSource(big)).toBe(false);
  const first = performance.now() - started;
  const again = performance.now();
  for (let index = 0; index < 50; index += 1) requiresMarkdownSource(big);
  // Fifty repeats of the same text cost less than lexing it once.
  expect(performance.now() - again).toBeLessThan(first);
  expect(requiresMarkdownSource(`${big}<div>html</div>\n`)).toBe(true);
  expect(requiresMarkdownSource(`${big}<div>html</div>\n`, true)).toBe(false);
}, 30_000);

test("the page title is read from the first block only, whatever follows", () => {
  const body = "\n\nBody paragraph.\n\n## Later\n\n".repeat(5_000);
  expect(wikiPageHeading(`# Client Alpha${body}`, "File")).toEqual({ title: "Client Alpha", heading: { start: 0, end: 14 } });
  expect(wikiPageHeading(`\n\nClient Beta\n===${body}`, "File").title).toBe("Client Beta");
  expect(wikiPageHeading(`Intro line\n# not a title${body}`, "File")).toEqual({ title: "File", heading: null });
  expect(wikiPageHeading("```\n# code\n\n```\n", "File")).toEqual({ title: "File", heading: null });
});
