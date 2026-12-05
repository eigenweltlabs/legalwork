let contents: Promise<typeof import("./core-skills.js")> | undefined;

/** The bundled core files (about 7 MB of text) load when they are written or read, not with the server. */
export function coreSkillContents() {
  return contents ??= import("./core-skills.js");
}

/** Content of one bundled core file, by its path in CORE_OPENCODE_PATHS. */
export async function coreSkillContent(path: string) {
  const file = (await coreSkillContents()).CORE_OPENCODE_FILES.find(item => item.path === path);
  if (!file) throw new Error(`The bundled core file ${path} is missing from this build.`);
  return file.content;
}
