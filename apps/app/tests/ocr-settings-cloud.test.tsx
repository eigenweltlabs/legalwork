import { expect, test } from "bun:test";
import type { OcrSettingsView } from "@legalwork/types/ocr";
import { ocrCloudDetails, ocrEngineName } from "../src/react-app/domains/settings/pages/ocr-settings-section";

type Engine = OcrSettingsView["engines"][number];
const cloud: Engine = { id: "cloud-ocr", label: "Example OCR (EU)", kind: "cloud-ocr", model: "document-ocr-eu", managed: true,
  provider: "Example Cloud", region: "EU", languages: null, keyConfigured: false, status: "ready" };

test("cloud OCR shows the model name, provider and region the firm's platform names, and a neutral name otherwise", () => {
  expect(ocrEngineName(cloud)).toBe("Example OCR (EU)");
  expect(ocrCloudDetails(cloud)).toBe("Provided by Example Cloud · Region EU");
  const unknown: Engine = { ...cloud, label: "Eigenwelt cloud OCR", model: "cloud-ocr", provider: undefined, region: undefined, status: "disconnected" };
  expect(ocrEngineName(unknown)).toBe("Eigenwelt cloud OCR");
  expect(ocrCloudDetails(unknown)).toBeNull();
  const custom: Engine = { id: "server-1", label: "Firm OCR", kind: "mistral-ocr", model: "mistral-ocr-latest", languages: null, keyConfigured: true, status: "ready" };
  expect(ocrEngineName(custom)).toBe("mistral-ocr-latest");
  expect(ocrCloudDetails(custom)).toBeNull();
});
