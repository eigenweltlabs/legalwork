import { expect, test } from "bun:test";
import { driveIcon } from "./drive-icons.js";

test("a sync folder's icon is the one macOS shows for it, once per service; none for an app that isn't here or off a Mac", async () => {
  const icloud = await driveIcon("iCloud Drive");
  if (process.platform === "darwin") {
    expect(icloud?.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(icloud?.app).toBe(false);
    expect(await driveIcon("iCloud Drive")).toBe(icloud);
  } else expect(icloud).toBeNull();
  expect(await driveIcon("No Such Sync App")).toBeNull();
});
