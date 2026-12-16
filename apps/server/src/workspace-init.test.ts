import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ensureWorkspaceFiles, ensureCoreOpencodeFiles } from "./workspace-init.js";
import { legalworkExtensionsPreviewPluginPath, legalworkPluginPath } from "./legalwork-extensions-plugin-path.js";
import * as availability from "./project-availability.js";

async function withWorkspace(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-workspace-init-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("ensureWorkspaceFiles", () => {
  test("legacy migration initialization avoids pinning the whole support tree", async () => {
    const pin = spyOn(availability, "keepProjectStateDownloaded").mockResolvedValue();
    try {
      await withWorkspace(async root => {
        await ensureWorkspaceFiles(root, "starter", { skipCloudPin: true });
        expect(pin).not.toHaveBeenCalled();
        await ensureWorkspaceFiles(root, "starter");
        expect(pin).toHaveBeenCalledWith(root, { managedHome: undefined });
        await ensureWorkspaceFiles(root, "starter", { managedHome: true });
        expect(pin).toHaveBeenLastCalledWith(root, { managedHome: true });
      });
    } finally { pin.mockRestore(); }
  });
  test("managed projects keep metadata without seeding or overwriting bundled capability copies", async () => {
    await withWorkspace(async root => {
      await ensureWorkspaceFiles(root, "starter");
      expect(await readFile(join(root, ".opencode", "legalwork.json"), "utf8")).toContain('"authorizedRoots"');
      expect(await stat(join(root, ".opencode", "skills")).catch(() => null)).toBeNull();
      expect(await stat(join(root, ".opencode", "agents")).catch(() => null)).toBeNull();
      expect(await stat(join(root, ".opencode", "commands")).catch(() => null)).toBeNull();
      const oldCopy = join(root, ".opencode", "skills", "docx-edit", "SKILL.md");
      await mkdir(dirname(oldCopy), { recursive: true }); await writeFile(oldCopy, "Preserve this existing copy.");
      await ensureWorkspaceFiles(root, "starter");
      expect(await readFile(oldCopy, "utf8")).toBe("Preserve this existing copy.");
    });
  });
  test("startup leaves a disconnected project folder missing", async () => {
    await withWorkspace(async (root) => {
      const disconnected = join(root, "Disconnected project");
      expect(await ensureWorkspaceFiles(disconnected, "starter")).toEqual({ changed: false, reloadReasons: [] });
      expect(await stat(disconnected).catch(() => null)).toBeNull();
    });
  });
  test("the private library seeds bundled-core skills independently of project initialization", async () => {
    await withWorkspace(async (root) => {
      await ensureWorkspaceFiles(root, "starter");
      const reloadReasons = await ensureCoreOpencodeFiles(root);
      const legalwork = await readFile(join(root, ".opencode", "legalwork.json"), "utf8");
      await expect(readFile(join(root, "opencode.jsonc"), "utf8")).rejects.toThrow();
      expect(legalwork).toContain('"authorizedRoots"');

      await expect(stat(join(root, ".opencode", "skills", "tabular-review"))).rejects.toThrow();
      const reviewSkill = await readFile(join(root, ".opencode", "skills", "start-tabular-review", "SKILL.md"), "utf8");
      expect(reviewSkill).toContain("name: start-tabular-review");
      const authoring = await readFile(join(root, ".opencode", "skills", "author-review-prompts", "SKILL.md"), "utf8");
      expect(authoring).toContain("legalwork_review_library_save");
      expect(authoring).toContain('kind: "set"');
      expect(reviewSkill).toContain("legalwork_review_start");
      await expect(stat(join(root, ".opencode", "skills", "pdf-tools", "assets", "vendor", "pdf.min.js"))).resolves.toBeDefined();
      await expect(stat(join(root, ".opencode", "agents", "document-extractor.md"))).resolves.toBeDefined();
      await expect(stat(join(root, ".opencode", "agents", "fusion-candidate.md"))).resolves.toBeDefined();
      expect([...reloadReasons].sort()).toEqual(["agents", "commands", "skills"]);

      // idempotent: a second ensure writes nothing
      const secondResult = await ensureCoreOpencodeFiles(root);
      expect(secondResult).toEqual([]);
    });
  });

  test("uses shipped extension preview plugin", async () => {
    const pluginPath = legalworkExtensionsPreviewPluginPath();
    const plugin = await readFile(pluginPath, "utf8");
    expect(pluginPath).toContain(join("opencode-plugins", "legalwork-extensions-preview", "index.js"));
    expect(plugin).toContain("legalwork_extension_call");
  });

  test("uses external resources plugin path in packaged Electron", () => {
    const previousResourcesPath = process.resourcesPath;
    const resourcesPath = join("/Applications", "LegalWork.app", "Contents", "Resources");
    process.resourcesPath = resourcesPath;
    try {
      const pluginPath = legalworkPluginPath(
        "legalwork-extensions-preview",
        join(resourcesPath, "app.asar", "server", "dist"),
      );

      expect(pluginPath).toBe(join(resourcesPath, "opencode-plugins", "legalwork-extensions-preview", "index.js"));
      expect(pluginPath).not.toContain("app.asar");
    } finally {
      if (previousResourcesPath) {
        process.resourcesPath = previousResourcesPath;
      } else {
        delete process.resourcesPath;
      }
    }
  });

  test("does not create workspace extension preview plugin", async () => {
    await withWorkspace(async (root) => {
      await ensureWorkspaceFiles(root, "starter");
      await expect(stat(join(root, ".opencode", "plugins", "legalwork-extensions-preview.ts"))).rejects.toThrow();
    });
  });

  test("does not rewrite existing LegalWork agents", async () => {
    await withWorkspace(async (root) => {
      await mkdir(join(root, ".opencode", "agents"), { recursive: true });
      await writeFile(join(root, ".opencode", "agents", "legalwork.md"), "---\ndescription: Old\n---\n\nOld instructions\n", "utf8");
      const result = await ensureWorkspaceFiles(root, "starter");
      const agent = await readFile(join(root, ".opencode", "agents", "legalwork.md"), "utf8");
      expect(agent).toContain("Old instructions");
      expect(agent).not.toContain("LegalWork Artifacts");
      expect(result.reloadReasons).toEqual([]);
    });
  });

  test("the private library refreshes a stale bundled file (older copy, no stamp)", async () => {
    await withWorkspace(async (root) => {
      const tpl = join(root, ".opencode", "skills", "pdf-tools", "SKILL.md");
      await mkdir(dirname(tpl), { recursive: true });
      await writeFile(tpl, "OLD UGLY TEMPLATE", "utf8");

      const result = await ensureCoreOpencodeFiles(root);
      const after = await readFile(tpl, "utf8");
      expect(after).not.toBe("OLD UGLY TEMPLATE");
      expect(after).toContain("pdf-tools");
      expect(result).toContain("skills");

      // now stamped at the current bundle — a second ensure is a no-op
      const second = await ensureCoreOpencodeFiles(root);
      expect(second).toEqual([]);
    });
  });

  test("upgrades the offline Word parser in already-stamped workspaces", async () => {
    await withWorkspace(async (root) => {
      const engine = join(root, ".opencode", "skills", "docx-edit", "assets", "vendor", "docx-engine.mjs");
      await mkdir(dirname(engine), { recursive: true });
      await writeFile(engine, "// old @xmldom/xmldom@0.9.10 engine", "utf8");
      await writeFile(join(root, ".opencode", ".legalwork-core"), "previous-release-bundle", "utf8");
      const result = await ensureCoreOpencodeFiles(root);
      const updated = await readFile(engine, "utf8");
      expect(updated).toContain("@xmldom+xmldom@0.9.12/");
      expect(updated).not.toContain("@xmldom+xmldom@0.9.10/");
      const assets = join(root, ".opencode", "skills", "docx-edit", "assets");
      expect(await readFile(join(assets, "populate-template.py"), "utf8")).toContain("def populate(");
      expect(await readFile(join(assets, "verify-evidence.py"), "utf8")).toContain("def verify(");
      expect(result).toContain("skills");
      expect(await ensureCoreOpencodeFiles(root)).toEqual([]);
    });
  });

  test("does not rewrite an existing valid opencode config", async () => {
    await withWorkspace(async (root) => {
      const configPath = join(root, "opencode.jsonc");
      const config = `{
  // User formatting should survive routine workspace resolution.
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "custom"
}
`;
      await writeFile(configPath, config, "utf8");

      const result = await ensureWorkspaceFiles(root, "starter");

      expect(await readFile(configPath, "utf8")).toBe(config);
      expect(result.reloadReasons).not.toContain("config");
    });
  });

  test("does not add a default agent to an existing valid opencode config", async () => {
    await withWorkspace(async (root) => {
      const configPath = join(root, "opencode.jsonc");
      const config = `{
  // Existing project configs must not trigger reload events on route reads.
  "$schema": "https://opencode.ai/config.json"
}
`;
      await writeFile(configPath, config, "utf8");

      const result = await ensureWorkspaceFiles(root, "starter");

      expect(await readFile(configPath, "utf8")).toBe(config);
      expect(result.reloadReasons).not.toContain("config");
    });
  });

  test("does not repair or inject into desktop-created schema-only opencode config", async () => {
    await withWorkspace(async (root) => {
      await mkdir(join(root, ".opencode"), { recursive: true });
      await writeFile(join(root, ".opencode", "legalwork.json"), "{}\n", "utf8");
      const configPath = join(root, "opencode.jsonc");
      await writeFile(configPath, `{
  "$schema": "https://opencode.ai/config.json"
}
`, "utf8");

      const result = await ensureWorkspaceFiles(root, "starter");
      const config = await readFile(configPath, "utf8");

      expect(config).toBe(`{
  "$schema": "https://opencode.ai/config.json"
}
`);
      expect(result.reloadReasons).not.toContain("config");
    });
  });
});
