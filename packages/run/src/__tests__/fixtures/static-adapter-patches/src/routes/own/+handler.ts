// A route with no page that answers with HTML of its own.
export const GET: MarkoRun.Handler = () =>
  new Response("<!doctype html><h1>Own page</h1>", {
    headers: { "content-type": "text/html;charset=UTF-8" },
  });
