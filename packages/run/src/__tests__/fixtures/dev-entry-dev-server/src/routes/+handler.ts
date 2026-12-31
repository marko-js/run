import { match } from "@marko/run/router";

import { instance, isRoute, reads } from "../state";

export const GET: MarkoRun.Handler = async ({ request, url }, next) => {
  if (url.searchParams.has("slow")) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return next({
    reads,
    copy:
      match("GET", url.pathname) &&
      isRoute(url.pathname) &&
      request.headers.get("x-entry-instance") === instance
        ? "shared"
        : "separate",
  });
};
