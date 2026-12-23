import { parse } from "vite";

/** The names a JavaScript module exports. */
export async function parseExports(code: string) {
  const { module, errors } = await parse("module.js", code);
  if (errors.length) {
    throw new SyntaxError(errors[0].codeframe ?? errors[0].message);
  }

  const names: string[] = [];
  for (const { entries } of module.staticExports) {
    for (const { exportName } of entries) {
      if (exportName.kind === "Default") names.push("default");
      else if (exportName.name) names.push(exportName.name);
    }
  }
  return names;
}
