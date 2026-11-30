import assert from "assert";

import type { Assert, Step, StepContext } from "../../main.test";

// Only the dev server shows error locations.
export const skip_preview = true;

// The suite runs under tsx, which turns on Node's source maps; `marko-run dev`
// starts without them.
export const assert_dev: Assert = async (_, block) => {
  const { sourceMapsEnabled } = process;
  process.setSourceMapsEnabled(false);
  try {
    await block();
  } finally {
    process.setSourceMapsEnabled(sourceMapsEnabled);
  }
};

async function locatesError(
  { page }: StepContext,
  path: string,
  location: string,
) {
  const logged: string[] = [];
  const { error } = console;
  console.error = (...args) => logged.push(args.join(" "));
  let body: string;
  try {
    const res = await page.fetch(path);
    // Fails the streamed page, whose first flush is what resolved the fetch.
    (globalThis as any).resolveStream?.({});
    body = await res.text();
  } finally {
    console.error = error;
  }

  assert.equal(firstLocation(logged.join("\n")), location);
  assert.equal(firstLocation(body), location);
}

/** The first file and line of the fixture that the text mentions. */
function firstLocation(text: string) {
  return /\/fixtures\/dev-error-locations\/([^:\n]+:\d+)/.exec(
    text.replace(/\\+/g, "/"),
  )?.[1];
}

export const steps: Step[] = [
  (ctx) => locatesError(ctx, "/page", "src/routes/page/+page.marko:8"),
  (ctx) => locatesError(ctx, "/tag", "src/tags/broken.marko:7"),
  (ctx) => locatesError(ctx, "/layout", "src/routes/layout/+layout.marko:4"),
  (ctx) => locatesError(ctx, "/handler", "src/routes/handler/+handler.ts:10"),
  (ctx) => locatesError(ctx, "/guarded", "src/routes/guarded/+middleware.ts:10"),
  (ctx) => locatesError(ctx, "/stream", "src/routes/stream/+page.marko:12"),
];
