import { compactAgentContext } from "./compact-agent-context.js";
import { registerModelContext } from "./native-review-worker.js";
import { registerBoundedProviderRetries } from "./bounded-provider-retries.js";
/**
 * LegalWork Capabilities Knowledge Plugin
 *
 * Reports the project's writing preferences as a reminder and bounds provider
 * retries. Product how-to lives in the bundled legalwork-help skill.
 */

import { Plugin } from "@opencode/plugin";
import { registerAppStateReminders } from "./native-app-state-reminders.js";
import { projectPersonalizationPrompt } from "./project-personalization.js";

export default Plugin.define({
  id: "legalwork.capabilities",
  async setup(ctx) {
    const cleanup = await registerAppStateReminders(ctx, {
      topic: "project-prompt",
      read: (_sessionID, directory) => projectPersonalizationPrompt(directory),
      cleared: "The project personalisation was removed. Earlier project personalisation reminders no longer apply; use the global writing preferences again.",
    });
    await registerModelContext(ctx, compactAgentContext);
    await registerBoundedProviderRetries(ctx);
    return cleanup;
  },
});
