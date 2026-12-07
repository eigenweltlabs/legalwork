import { combinedPlugin } from "./combined-plugins.js";
import sandbox from "./legalwork-sandbox.js";

/** The protected-execution plugin of the shared document, as a combined plugin so that its repetition in the mandatory list starts it once. See combined-plugins.ts. */
export default combinedPlugin("legalwork.plugins.sandbox", [sandbox]);
