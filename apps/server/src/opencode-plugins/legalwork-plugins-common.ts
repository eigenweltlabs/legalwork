import { combinedPlugin } from "./combined-plugins.js";
import plugin0 from "./legalwork-extensions-preview.js";
import plugin1 from "./legalwork-capabilities-knowledge.js";
import plugin2 from "./legalwork-legalmemory-knowledge.js";
import plugin3 from "./legalwork-anthropic-adaptive-thinking.js";
import plugin4 from "./legalwork-anthropic-tool-schema.js";
import plugin5 from "./legalwork-openai-tool-call-ids.js";
import plugin6 from "./legalwork-word-tools.js";
import plugin7 from "./legalwork-excel-tools.js";
import plugin8 from "./legalwork-powerpoint-tools.js";
import plugin9 from "./legalwork-benchmark-tools.js";
import plugin10 from "./legalwork-skill-tools.js";
import plugin11 from "./legalwork-storage-tools.js";
import plugin12 from "./legalwork-task-tools.js";
import plugin13 from "./legalwork-calendar-tools.js";
import plugin14 from "./legalwork-support-tools.js";
import plugin15 from "./legalwork-draft-tools.js";
import plugin16 from "./legalwork-scheduled-task-tools.js";
import plugin17 from "./legalwork-assistant-tools.js";
import plugin18 from "./legalwork-project-tools.js";
import plugin19 from "./legalwork-tool-output.js";
import plugin20 from "./legalwork-tool-recovery.js";
import plugin21 from "./legalwork-review-tools.js";
import plugin22 from "./legalwork-wiki-tools.js";
import plugin23 from "./legalwork-org-policy-guard.js";

/** The plugins of the shared configuration document (an authored project document can remove them). See combined-plugins.ts. */
export default combinedPlugin("legalwork.plugins.common", [plugin0, plugin1, plugin2, plugin3, plugin4, plugin5, plugin6, plugin7, plugin8, plugin9, plugin10, plugin11, plugin12, plugin13, plugin14, plugin15, plugin16, plugin17, plugin18, plugin19, plugin20, plugin21, plugin22, plugin23]);
