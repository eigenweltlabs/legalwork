import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { isTranscriptionReady, useRecorderStore } from "../recorder/recorder-store";

/** Chat can use the account's cloud model without initializing recording,
 * enumerating microphones or asking for device access at app launch.
 * Preserve a working selection, including an installed local model. */
export async function chooseCloudDictation(): Promise<boolean> {
  if (!isDesktopRuntime()) return false;
  const store = useRecorderStore.getState();
  if (isTranscriptionReady(store)) return true;
  await store.refreshBootstrap();
  const current = useRecorderStore.getState();
  if (isTranscriptionReady(current)) return true;
  const models = current.bootstrap?.cloud?.models.filter((model) => model.enabled && model.available) ?? [];
  const model = models.find((each) => each.model === current.cloudModelId) ?? models[0];
  if (!model) return false;
  current.setTranscriptionSource("cloud", model.model);
  return isTranscriptionReady(useRecorderStore.getState());
}
