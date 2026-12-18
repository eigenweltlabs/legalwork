import { expect, test } from "bun:test"
import { parseWebSearchResults } from "../src/lib/websearch-results"

test("native search links and older saved results remain readable", () => {
  expect(parseWebSearchResults("## [First](https://example.org/a(b))\nPublished: 2020-01-02T00:00:00.000Z\n\nSummary\n\n## [Second](https://example.org/b)\n\nText")).toEqual([
    { title: "First", url: "https://example.org/a(b)", description: "Summary" },
    { title: "Second", url: "https://example.org/b", description: "Text" },
  ])
  expect(parseWebSearchResults("Title: Earlier\nURL: https://example.org/legacy\nHighlights:\nSource")).toEqual([
    { title: "Earlier", url: "https://example.org/legacy", description: "Source" },
  ])
  expect(parseWebSearchResults("## [Invalid](javascript:alert(1))")).toEqual([])
  expect(parseWebSearchResults("No search results found.")).toEqual([])
})
