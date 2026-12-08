import fs from "fs";
import { createRequire } from "module";

import type { Step, StepContext } from "../../main.test";

// A link patches the page, keeping the layout's state. It needs an @marko/vite
// and Marko with patches, so it runs once the installed ones have them.
const require = createRequire(import.meta.url);
const resolve = (id: string) => {
  try {
    return require.resolve(id);
  } catch {
    return "";
  }
};
export const skip_preview = !(
  fs.readFileSync(resolve("@marko/vite"), "utf8").includes("@marko/vite/patch") &&
  resolve("@marko/runtime-tags/html/patch")
);
// The dev server's modules load in jsdom without the router's fetch running.
export const skip_dev = true;

export const steps: Step[] = [
  ({ page }) => page.click("button"),
  (ctx) => follow(ctx, "/about"),
  ({ page }) => page.click("button"),
  (ctx) => follow(ctx, "/"),
];

// Follows the page's link and waits for its patch: a document load would
// replace the window, and the clicks with it.
async function follow({ page }: StepContext, path: string) {
  const { window } = page;
  page.document.querySelector("a")!.click();
  for (let i = 0; i < 200 && window!.location.pathname !== path; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await page.settle();
  // jsdom's window stays at its URL when the router loads a document instead.
  if (page.window !== window || window!.location.pathname !== path) {
    throw new Error("The link did not patch the page.");
  }
}
