export const POST = Run.POST((_ctx, next) => {
  return next({ errors: ["Name is too short"] });
});
