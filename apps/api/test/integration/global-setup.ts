import { createGlobalSetup } from "@lomi/testing/global-setup";

// Vitest's globalSetup takes a file path, so each app keeps this one-line entry.
// Redis too: the upload tests run the real ExtractionQueue.
export default createGlobalSetup({ redis: true });
