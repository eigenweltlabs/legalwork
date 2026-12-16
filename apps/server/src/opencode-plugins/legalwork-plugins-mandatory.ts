import { combinedPlugin } from "./combined-plugins.js";
import plugin0 from "./legalwork-costs.js";
import plugin1 from "./legalwork-project-admission.js";
import plugin2 from "./legalwork-product-scope.js";
import plugin3 from "./legalwork-digest-tools.js";
import plugin4 from "./legalwork-history-image-tools.js";

/** The process-owned plugins before the Effect-based image capture plugin, which stays a separate engine plugin. See combined-plugins.ts. */
export default combinedPlugin("legalwork.plugins.mandatory", [plugin0, plugin1, plugin2, plugin3, plugin4]);
