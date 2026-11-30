export const POST = Run.POST(async (ctx, next) => {
  const name = String((await ctx.request.formData()).get("name"));
  if (name.length < 3) {
    return next({ error: "Name is too short", values: { name } });
  }
  return ctx.redirect("/members", 303);
});
