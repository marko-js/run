import CustomPage from "./custom-page.marko";

// A route with no page that renders a template the patch app doesn't hold.
export const GET: MarkoRun.Handler = (ctx) => ctx.render(CustomPage, {});
