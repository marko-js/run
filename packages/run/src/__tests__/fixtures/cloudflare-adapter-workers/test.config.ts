import { Assert, Step, StepContext } from "../../main.test";

export const steps: Step[] = [
  (ctx) => click(ctx),
  (ctx) => click(ctx),
  (ctx) => click(ctx),
];

// The first dependency optimization can restart workerd during navigation.
export const assert_dev: Assert = (_page, block) => retryInitialLoad(block);

async function retryInitialLoad(block: () => Promise<void>) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await block();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function click({ page }: StepContext) {
  await page.click("button");
}
