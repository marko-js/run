import type { ESTree } from "vite";

import { href, parsePathParts } from "../../runtime/url-builder";

interface HrefEdit {
  /** Start offset in the source (from the AST node). */
  start: number;
  /** End offset in the source (from the AST node). */
  end: number;
  /** The replacement source code to insert. */
  code: string;
}

type HrefHelper = "href" | "href_path" | "href_values" | "href_keys";

export type HrefReplacement =
  | {
      /** No helper: the call became a literal. */
      helper: false;
      /** Source edits to apply for this call site. */
      edits: HrefEdit[];
    }
  | {
      /** The runtime helper the edits call. */
      helper: HrefHelper;
      /** The name the edits call it by, unused elsewhere in the module. */
      local: string;
      /** Source edits to apply for this call site. */
      edits: HrefEdit[];
    };

export interface HrefReplacements {
  /** Source edits to apply, grouped by call site. */
  replacements: HrefReplacement[];
  /** A call whose params cannot be built; the build fails with it. */
  error?: { message: string; pos: number };
}

interface ParsedPath {
  /** Static segments alternating with param slots: [static, static, ...]. */
  segments: string[];
  /** Param info in path order. */
  params: string[];
}

/**
 * Walk an ESTree AST and find `Run.href(pathString, options?)` call
 * expressions that can be optimized.
 *
 * Returns surgical replacements (multiple per call site)
 * that can be applied via magic string.
 *
 * Optimization tiers:
 *
 * - **Tier 0 (fully static):** Both path and options are compile-time constants.
 *   Single replacement of the entire call with a string literal.
 *
 * - **Tier 1a (href_path):** Static path, visible params, no other options.
 *   Single replacement of the entire call with a tagged template.
 *
 * - **Tier 1b (href_values):** Static path, visible params, plus other options.
 *   Three replacements: callee → tagged template, delete first arg, delete
 *   params property — preserving the original options object.
 *
 * - **Tier 2 (href_keys):** Static path, opaque options.
 *   Two replacements: callee → tagged template, delete first arg.
 *
 * - **Fallback (href):** Dynamic path or unserializable AST.
 *   Single replacement of the callee only.
 *
 * @param ast   The ESTree AST to walk.
 */
export function findHrefReplacements(
  code: string,
  ast: ESTree.Program,
): HrefReplacements {
  const replacements: HrefReplacement[] = [];
  let error: HrefReplacements["error"];
  const consumed: HrefEdit[] = [];
  const add = (replacement: HrefReplacement) => {
    replacements.push(replacement);
    consumed.push(...replacement.edits);
  };
  // The helpers are imported under names no identifier in the module uses, so
  // a local `href` (a param, a loop variable) cannot shadow or clash with one.
  const locals = new Map<HrefHelper, string>();
  let usedNames: Set<string> | undefined;
  const local = (helper: HrefHelper) => {
    let name = locals.get(helper);
    if (!name) {
      usedNames ??= collectIdentifierNames(ast);
      name = helper;
      for (let i = 1; usedNames.has(name); i++) name = `${helper}$${i}`;
      usedNames.add(name);
      locals.set(helper, name);
    }
    return name;
  };

  if (hasRunBinding(ast)) {
    return { replacements };
  }

  walk(ast, (node: ESTree.Node) => {
    if (node.type !== "CallExpression") return;

    // A call inside a range an outer call already rewrote is dead source;
    // recording its edits would corrupt the outer replacement.
    if (
      consumed.some((edit) => node.start < edit.end && node.end > edit.start)
    ) {
      return;
    }

    const callee = node.callee;
    if (!isRunHrefCallee(callee)) {
      return;
    }

    const args = node.arguments;
    if (
      args.length === 0 ||
      args.length > 2 ||
      args.some((a) => a.type === "SpreadElement")
    ) {
      return;
    }

    const pathString = tryStaticEval(args[0] as ESTree.Expression)?.value;

    if (typeof pathString !== "string") {
      // Dynamic path — just replace callee with runtime href
      add({
        helper: "href",
        local: local("href"),
        edits: [{ start: callee.start, end: callee.end, code: local("href") }],
      });
      return;
    }

    // No options — tier 0 (just the path string)
    if (args.length === 1) {
      add({
        helper: false,
        edits: [
          {
            start: node.start,
            end: node.end,
            code: JSON.stringify(pathString),
          },
        ],
      });
      return;
    }

    const optionsNode = args[1];

    // A nested call would be copied into (or erased by) the outer rewrite;
    // replacing only the callee keeps it live for its own optimization pass.
    if (containsRunHrefCall(optionsNode)) {
      add({
        helper: "href",
        local: local("href"),
        edits: [{ start: callee.start, end: callee.end, code: local("href") }],
      });
      return;
    }

    const optionsObject = tryStaticEval(optionsNode)?.value;

    if (
      optionsObject &&
      typeof optionsObject === "object" &&
      !Array.isArray(optionsObject)
    ) {
      let url: string;
      try {
        url = href(pathString, optionsObject);
      } catch (err) {
        error ??= { message: (err as Error).message, pos: node.start };
        return;
      }
      add({
        helper: false,
        edits: [
          { start: node.start, end: node.end, code: JSON.stringify(url) },
        ],
      });
      return;
    }

    const parsed = parsePathPattern(pathString);

    // Try tier 1: object literal with extractable params
    if (optionsNode.type === "ObjectExpression") {
      const params = tryExtractObjectProperty(optionsNode, "params");
      if (params && parsed.params.every((p) => params.map.has(p))) {
        const pathPart = buildPathTemplate(code, parsed, params.map);

        if (params.only) {
          // Tier 1a: href_path — replace entire call
          add({
            helper: "href_path",
            local: local("href_path"),
            edits: [
              {
                start: node.start,
                end: node.end,
                code: local("href_path") + "`" + pathPart + "`",
              },
            ],
          });
        } else {
          // Tier 1b: href_values — tag the options, drop the params property
          const props = optionsNode.properties;
          const remaining = props.filter((_, i) => i !== params.index);

          // `{ ...x }` with params gone is just `x`.
          if (remaining.length === 1 && remaining[0].type === "SpreadElement") {
            add({
              helper: "href_values",
              local: local("href_values"),
              edits: [
                {
                  start: node.start,
                  end: remaining[0].argument.start,
                  code: local("href_values") + "`${",
                },
                {
                  start: remaining[0].argument.end,
                  end: node.end,
                  code: "}" + pathPart + "`",
                },
              ],
            });
          } else {
            add({
              helper: "href_values",
              local: local("href_values"),
              edits: [
                {
                  start: node.start,
                  end: optionsNode.start,
                  code: local("href_values") + "`${",
                },
                {
                  start: optionsNode.end,
                  end: node.end,
                  code: "}" + pathPart + "`",
                },
                params.index < props.length - 1
                  ? {
                      start: props[params.index].start,
                      end: props[params.index + 1].start,
                      code: "",
                    }
                  : {
                      start: props[params.index - 1].end,
                      end: props[params.index].end,
                      code: "",
                    },
              ],
            });
          }
        }
        return;
      }
    }

    // Tier 2: static path, opaque options — wrap options in tagged template
    add({
      helper: "href_keys",
      local: local("href_keys"),
      edits: [
        {
          start: node.start,
          end: optionsNode.start,
          code: local("href_keys") + "`${",
        },
        {
          start: optionsNode.end,
          end: node.end,
          code: `}${buildPathTemplate(code, parsed)}\``,
        },
      ],
    });
  });

  return { replacements, error };
}

function isRunHrefCallee(callee: ESTree.Node): boolean {
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Run" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "href"
  );
}

function containsRunHrefCall(node: ESTree.Node): boolean {
  let found = false;
  walk(node, (n: ESTree.Node) => {
    if (!found && n.type === "CallExpression" && isRunHrefCallee(n.callee)) {
      found = true;
    }
  });
  return found;
}

/**
 * Detect whether any declaration in the module binds the name `Run` —
 * imports, variable/function/class declarations, function params, or
 * catch clause params.
 */
function hasRunBinding(ast: ESTree.Program): boolean {
  let found = false;

  const checkPattern = (pattern: ESTree.Node | null | undefined) => {
    if (!pattern || found) return;
    switch (pattern.type) {
      case "Identifier":
        if (pattern.name === "Run") found = true;
        break;
      case "ObjectPattern":
        for (const prop of pattern.properties) {
          checkPattern(
            prop.type === "RestElement" ? prop.argument : prop.value,
          );
        }
        break;
      case "ArrayPattern":
        for (const element of pattern.elements) checkPattern(element);
        break;
      case "AssignmentPattern":
        checkPattern(pattern.left);
        break;
      case "RestElement":
        checkPattern(pattern.argument);
        break;
    }
  };

  walk(ast, (node: ESTree.Node) => {
    if (found) return;
    switch (node.type) {
      case "VariableDeclarator":
        checkPattern(node.id);
        break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if ("id" in node) checkPattern(node.id);
        for (const param of node.params) checkPattern(param);
        break;
      case "ClassDeclaration":
      case "ClassExpression":
        checkPattern(node.id);
        break;
      case "CatchClause":
        checkPattern(node.param);
        break;
      case "ImportDefaultSpecifier":
      case "ImportSpecifier":
      case "ImportNamespaceSpecifier":
        checkPattern(node.local);
        break;
    }
  });

  return found;
}

// The names the module binds or references: property names (`Run.href`'s
// `href`) and keys are neither, so they do not count.
function collectIdentifierNames(ast: ESTree.Program) {
  const names = new Set<string>();
  const keys = new WeakSet<ESTree.Node>();
  walk(ast, (node: ESTree.Node) => {
    switch (node.type) {
      case "MemberExpression":
        if (!node.computed) keys.add(node.property);
        break;
      case "Property":
        if (!node.computed && !node.shorthand) keys.add(node.key);
        break;
      case "MethodDefinition":
      case "PropertyDefinition":
        if (!node.computed) keys.add(node.key);
        break;
      case "Identifier":
        if (!keys.has(node)) names.add(node.name);
        break;
    }
  });
  return names;
}

function walk(node: ESTree.Node, visitor: (node: ESTree.Node) => void) {
  if (!node || typeof node !== "object") return;
  if (node.type) {
    visitor(node);
  }

  for (const key of Object.keys(node)) {
    if (
      key === "type" ||
      key === "start" ||
      key === "end" ||
      key === "loc" ||
      key === "range"
    ) {
      continue;
    }

    const child = (node as any)[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === "object" && item.type) {
          walk(item, visitor);
        }
      }
    } else if (child && typeof child === "object" && child.type) {
      walk(child, visitor);
    }
  }
}

/**
 * Parse a route path pattern into its static segments and param names.
 * Mirrors the parsing logic in url-builder.ts.
 *
 * Example: "/users/$id/posts/$$rest"
 * → { segments: ["/users/", "/posts/", ""], params: ["id", "rest"] }
 */
function parsePathPattern(path: string): ParsedPath {
  const parts = parsePathParts(path);
  return { segments: parts.slice(1) as string[], params: parts[0] };
}

/**
 * Build the path portion of a tagged template (without tag or backticks).
 * When paramsMap is provided, interpolates param values from source code.
 * When omitted (href_keys), interpolates param names as string literals.
 */
function buildPathTemplate(
  code: string,
  parsed: ParsedPath,
  paramsMap?: Map<string, ESTree.Expression>,
): string {
  let template = "";
  for (let i = 0; i < parsed.params.length; i++) {
    template += escapeTemplateChunk(parsed.segments[i]);
    if (paramsMap) {
      const valueNode = paramsMap.get(parsed.params[i])!;
      template += "${" + code.slice(valueNode.start, valueNode.end) + "}";
    } else {
      template += '${"' + parsed.params[i] + '"}';
    }
  }
  if (parsed.segments.length > parsed.params.length) {
    template += escapeTemplateChunk(
      parsed.segments[parsed.segments.length - 1],
    );
  }
  return template;
}

/**
 * Escape a static path chunk so it can be embedded in a template literal.
 */
function escapeTemplateChunk(value: string): string {
  return value.replace(/[`\\]/g, "\\$&").replace(/\$\{/g, "\\${");
}

function getStaticKey(
  prop: ESTree.ObjectProperty | ESTree.ObjectMethodProperty,
): string | null {
  if (prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string")
    return prop.key.value;
  return null;
}

/**
 * Try to statically evaluate an ESTree AST node to a JavaScript value.
 * Returns the value wrapped in an object, or `null` if the node cannot be
 * statically determined at build time.
 */
function tryStaticEval(node: ESTree.Node): { value: unknown } | null {
  switch (node.type) {
    case "Literal":
      return { value: node.value };

    case "TemplateLiteral":
      return node.expressions.length
        ? null
        : { value: node.quasis[0].value.cooked };

    case "ObjectExpression": {
      const value: Record<string, unknown> = {};
      for (const prop of node.properties) {
        if (prop.type === "SpreadElement" || prop.shorthand) return null;
        const key = getStaticKey(prop);
        if (!key) return null;
        const val = tryStaticEval(prop.value);
        if (!val) return null;
        value[key] = val.value;
      }
      return { value };
    }

    case "ArrayExpression": {
      const value: unknown[] = [];
      for (const elem of node.elements) {
        if (!elem || elem.type === "SpreadElement") return null;
        const val = tryStaticEval(elem);
        if (!val) return null;
        value.push(val.value);
      }
      return { value };
    }

    case "UnaryExpression":
      if (node.prefix && node.operator === "-") {
        const arg = tryStaticEval(node.argument);
        if (arg && typeof arg.value === "number") {
          return { value: -arg.value };
        }
      }
      return null;

    default:
      return null;
  }
}

/**
 * Try to extract static keys from a named property of an ObjectExpression.
 * Returns a map of key → value expression if all keys are static identifiers/string literals.
 * Returns null if the object doesn't have the named property or it's not analyzable.
 */
function tryExtractObjectProperty(
  obj: ESTree.ObjectExpression,
  propertyName: string,
) {
  const props = obj.properties;

  // Scanning from the end: a spread after the property would override it.
  for (let i = props.length - 1; i >= 0; i--) {
    const prop = props[i];
    if (prop.type === "SpreadElement") return null;
    if (getStaticKey(prop) !== propertyName) continue;

    // Found it — value must be an object literal with static keys
    if (prop.value.type !== "ObjectExpression") return null;

    const map = new Map<string, ESTree.Expression>();
    for (const paramProp of prop.value.properties) {
      if (
        paramProp.type === "SpreadElement" ||
        paramProp.kind !== "init" ||
        paramProp.method
      )
        return null;
      const paramKey = getStaticKey(paramProp);
      if (!paramKey) return null;
      map.set(paramKey, paramProp.value);
    }

    let only = i === props.length - 1;
    let j = i;
    while (only && j--) {
      const prop = props[j];
      only = prop.type === "Property" && getStaticKey(prop) === propertyName;
    }
    return { map, index: i, only };
  }

  return null;
}
