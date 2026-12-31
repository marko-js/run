import instance, { reads } from "../state";

export const GET: MarkoRun.Handler = async ({ request, url }, next) => {
  if (url.searchParams.has("slow")) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return next({
    reads,
    copy:
      request.headers.get("x-entry-instance") === instance
        ? "shared"
        : "separate",
  });
};
