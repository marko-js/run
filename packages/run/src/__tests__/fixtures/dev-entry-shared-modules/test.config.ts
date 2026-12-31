import { entryModuleSteps } from "../../utils/entry-module-steps";

// The entry's module graph is a dev-only concern: a build bundles one.
export const skip_preview = true;
export const entry = "src/index.ts";
export const timeout = 60000;
export const steps = entryModuleSteps(__dirname);
