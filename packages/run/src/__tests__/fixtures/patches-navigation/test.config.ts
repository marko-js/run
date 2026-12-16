import type { Step, StepContext } from "../../main.test";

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
