import type { Page } from "playwright";

export const entry = "src/index.ts";
export const skip_preview = true;

// Apps pick their settings with it, also in dev.
export async function assert_dev(_page: Page, fn: () => Promise<void>) {
  process.env.NODE_ENV = "staging";
  await fn();
}
