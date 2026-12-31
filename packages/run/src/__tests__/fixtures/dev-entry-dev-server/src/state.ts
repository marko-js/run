import { match } from "@marko/run/router";

export const instance = Math.random().toString(36).slice(2);
export const reads = [
  ...Object.keys(import.meta.glob("./items/*.ts")),
  import.meta.env.VITE_NEW,
].join();
export const isRoute = (pathname: string) => !!match("GET", pathname);
