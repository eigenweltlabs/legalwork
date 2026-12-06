import { combinedPlugin } from "./combined-plugins.js";
import plugin0 from "./legalwork-tool-image-originals.js";
import plugin1 from "./legalwork-managed-config.js";
import plugin2 from "./legalwork-model-catalog.js";
import plugin3 from "./legalwork-commands.js";
import plugin4 from "./legalwork-org-policy-guard.js";
import plugin5 from "./legalwork-sandbox.js";
import plugin6 from "./legalwork-legalmemory.js";

/** The process-owned plugins after the image capture plugin. Guards repeated from the shared document start only if it did not start them. See combined-plugins.ts. */
export default combinedPlugin("legalwork.plugins.mandatory-tail", [plugin0, plugin1, plugin2, plugin3, plugin4, plugin5, plugin6]);
