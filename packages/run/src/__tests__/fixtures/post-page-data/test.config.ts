import { Step, StepContext } from "../../main.test";

export const steps: Step[] = [submitInvalidName];

async function submitInvalidName({ page }: StepContext) {
  page.document.querySelector("input")!.value = "Al";
  await page.click("button");
}
