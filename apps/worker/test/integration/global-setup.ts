import { createGlobalSetup } from "@lomi/testing/global-setup";

// Vitest's globalSetup takes a file path, so each app keeps this one-line entry.
export default createGlobalSetup({ redis: true });
