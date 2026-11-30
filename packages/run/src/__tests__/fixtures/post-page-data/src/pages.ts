import type { ContextForFile } from "@marko/run";

import type {
  P1 as FormPage,
  P2 as LegacyPage,
  P3 as MembersPage,
} from "../.marko-run/routes";

// Nothing runs for this page's GET, so only POST passes `error` and `values`.
export function form($global: ContextForFile<FormPage>) {
  const name: string | undefined = $global.data.values?.name;
  if ($global.method === "POST") {
    const error: string = $global.data.error;
    return [name, error];
  }
  const values: undefined = $global.data.values;
  const untyped: unknown = $global.data.untyped;
  return [name, values, untyped];
}

export function unguardedForm($global: ContextForFile<FormPage>) {
  // @ts-expect-error GET renders this page without `values`
  return $global.data.values.name;
}

// Middleware types this page's GET data, so `in` still picks out POST's.
export function members($global: ContextForFile<MembersPage>) {
  const lists: Record<string, string[]> = $global.data;
  return "errors" in $global.data ? $global.data.errors.length : lists;
}

// This page's GET handler is untyped, so it may pass any key POST does.
export function legacy($global: ContextForFile<LegacyPage>) {
  return $global.method === "GET" && ($global.data.names as string[]);
}
