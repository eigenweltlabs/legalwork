import { isDesktopRuntime } from "@/app/lib/runtime-env";
import { isTranscriptionReady, useRecorderStore } from "../recorder/recorder-store";

/**
 * Without the Recorder app a member still dictates into the chat with the
 * microphone button. Their firm's cloud transcription becomes the model for
 * that, so no audio setup is needed: the microphone itself is asked for the
 * first time the button is pressed. A transcription that already works stays
 * as it is. Answers whether dictation is ready now; it is not when the account
 * offers no cloud transcription.
 */
export async function chooseCloudDictation(): Promise<boolean> {
  if (!isDesktopRuntime()) return false;
  const store = useRecorderStore.getState();
  await store.init();
  await store.refreshBootstrap();
  const current = useRecorderStore.getState();
  if (isTranscriptionReady(current)) return true;
  const models = current.bootstrap?.cloud?.models.filter((model) => model.enabled && model.available) ?? [];
  const model = models.find((each) => each.model === current.cloudModelId) ?? models[0];
  if (!model) return false;
  current.setTranscriptionSource("cloud", model.model);
  return isTranscriptionReady(useRecorderStore.getState());
}
