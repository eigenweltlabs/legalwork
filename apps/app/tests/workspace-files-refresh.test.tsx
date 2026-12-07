/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FILES_FALLBACK_REFRESH_MS, filesRefreshInterval } from "../src/react-app/domains/workspace/files-refresh";
import { FileSelectionProvider } from "../src/react-app/domains/workspace/file-selection";
import { FileEntryActions } from "../src/react-app/domains/session/panel/file-entry-actions";

test("a shown folder is re-read on the server's change events, and only slowly without them", () => {
  expect(filesRefreshInterval(true, true)).toBe(false);
  expect(filesRefreshInterval(true, false)).toBe(FILES_FALLBACK_REFRESH_MS);
  expect(FILES_FALLBACK_REFRESH_MS).toBeGreaterThanOrEqual(30_000);
  expect(filesRefreshInterval(false, false)).toBe(false);
});

test("a row's select checkbox names its file through an explicit label element", () => {
  const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <FileSelectionProvider scope="project">{toolbar => <>{toolbar}
      <FileEntryActions name="Letter.docx" actions={[]} pin={{ workspaceId: "ws", source: "local", path: "Letter.docx", name: "Letter.docx" }} onOpen={() => {}}>row</FileEntryActions>
    </>}</FileSelectionProvider>
  </QueryClientProvider>);
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
  expect(labelledBy).toBeTruthy();
  expect(html).toContain(`id="${labelledBy}" hidden="">Select Letter.docx</span>`);
});
