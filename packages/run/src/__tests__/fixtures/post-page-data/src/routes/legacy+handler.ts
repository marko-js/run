import type { NextFunction } from "@marko/run";

export function GET(_ctx: unknown, next: NextFunction) {
  return next({ names: ["Marko"] });
}

export const POST = Run.POST((_ctx, next) => {
  return next({ names: ["Marko"], errors: ["Name is too short"] });
});
