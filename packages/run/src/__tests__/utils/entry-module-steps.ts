import cluster from "cluster";
import fs from "fs";
import { dirname, join } from "path";

import type { Step, StepContext } from "../main.test";

/**
 * Edits a fixture whose entry and route import `src/state.ts`, which reads
 * `src/items` and an env variable. The page shows both, and "shared" when the entry and
 * route have the same copy of it.
 */
export function entryModuleSteps(dir: string): Step[] {
  async function editRoutes({ page }: StepContext) {
    const ids = workerIds().join();
    for (const [name, from, to] of [
      ["routes/+page.marko", "</main>", "<p>new page</p></main>"],
      ["routes/+handler.ts", '"shared"', '"shared, new handler"'],
    ]) {
      const text = /new \w+/.exec(to)![0];
      await withEdit(name, from, to, () =>
        until(async () => {
          const html = await rootHtml(page);
          return html.includes("shared") && html.includes(text);
        }, `the edited ${name}`),
      );
      await until(async () => {
        const html = await rootHtml(page);
        return html.includes("shared") && !html.includes(text);
      }, `the restored ${name}`);
    }
    // Longer than a restart takes to be asked for.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (workerIds().join() !== ids) {
      throw new Error("Editing a route restarted the entry's worker");
    }
  }

  async function editSharedModule({ page }: StepContext) {
    const restarted = watchRestarts(page);
    const stopRequests = keepRequesting(page);
    try {
      await withEdit("state.ts", "export", "// edited\nexport", restarted);
      await restarted();
    } finally {
      await stopRequests();
    }
  }

  async function addFilesSharedModuleReads({ page }: StepContext) {
    for (const [name, source, text] of [
      ["src/items/new.ts", "export {};\n", "items/new.ts"],
      [".env.local", "VITE_NEW=new-value\n", "new-value"],
    ]) {
      const file = join(dir, name);
      const hasText = async () => (await rootHtml(page)).includes(text);
      await save(file, source);
      try {
        await until(hasText, `the page to show ${text}`);
      } finally {
        fs.rmSync(file);
      }
      await until(async () => {
        const html = await rootHtml(page);
        return !!html && !html.includes(text);
      }, `the page to drop ${text}`);
    }
  }

  async function breakSharedModule({ page }: StepContext) {
    await withEdit(
      "state.ts",
      "export",
      'throw new Error("broken state");\nexport',
      () =>
        until(async () => {
          const res = await fetchRoot(page);
          return res?.status === 500 && /broken state/.test(await res.text());
        }, "the page to show the shared module's error"),
    );
    await until(
      async () => (await rootHtml(page)).includes("shared"),
      "the repaired module to be shared",
    );
    await until(() => workerIds().length === 1, "the old worker to exit");
  }

  async function withEdit(
    name: string,
    from: string,
    to: string,
    fn: () => Promise<void>,
  ) {
    const file = join(dir, "src", name);
    const source = fs.readFileSync(file, "utf8");
    await save(file, source.replace(from, to));
    try {
      await fn();
    } finally {
      await save(file, source);
    }
  }

  return [
    (ctx) => editRoutes(ctx),
    async (ctx) => {
      await addFilesSharedModuleReads(ctx);
      await editSharedModule(ctx);
    },
    (ctx) => breakSharedModule(ctx),
  ];
}

/** Returns a function that waits for one more fresh worker each time. */
function watchRestarts(page: StepContext["page"]) {
  let ids = workerIds().join();
  return async () => {
    await until(() => workerIds().join() !== ids, "a fresh worker");
    await until(() => workerIds().length === 1, "the old worker to exit");
    await until(
      async () => (await rootHtml(page)).includes("shared"),
      "the fresh worker to share its module",
    );
    ids = workerIds().join();
  };
}

/** Sends slow requests, which must be answered though their worker is replaced. */
function keepRequesting(page: StepContext["page"]) {
  const requests: Promise<Response | undefined>[] = [];
  const interval = setInterval(
    () => requests.push(fetchRoot(page, "?slow")),
    100,
  );
  return async () => {
    clearInterval(interval);
    for (const res of await Promise.all(requests)) {
      if (res && !res.ok) {
        throw new Error(`A request failed in a restart: ${await res.text()}`);
      }
    }
  };
}

/** Resolves to nothing when no worker takes the connection. */
function fetchRoot(page: StepContext["page"], search = "") {
  return page
    .fetch(new URL(`/${search}`, page.url()).href)
    .catch(() => undefined);
}

/** The page's HTML, or nothing when it did not answer with a page. */
async function rootHtml(page: StepContext["page"]) {
  const res = await fetchRoot(page);
  return res?.ok ? res.text() : "";
}

/** Dev can lose a save that comes within milliseconds of the one before it. */
async function save(file: string, source: string) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
}

function workerIds() {
  return Object.keys(cluster.workers || {});
}

async function until(fn: () => Promise<boolean> | boolean, label: string) {
  const deadline = Date.now() + 10000;
  do {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}
