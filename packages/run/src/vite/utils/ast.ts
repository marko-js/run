/** The names a module exports, from the program Rollup parsed it into. */
export function getExportIdentifiers(astProgramNode: any): string[] {
  const result: string[] = [];

  if (astProgramNode?.type === "Program") {
    for (const node of astProgramNode.body) {
      if (node.type === "ExportNamedDeclaration") {
        const { declaration, specifiers } = node;

        if (declaration) {
          if (declaration.type === "FunctionDeclaration" && declaration.id) {
            // export function foo() {}
            result.push(declaration.id.name);
          } else if (declaration.type === "VariableDeclaration") {
            // export const foo = () => {}, bar;
            for (const declarator of declaration.declarations) {
              if (declarator.id.type === "Identifier") {
                result.push(declarator.id.name);
              }
            }
          }
        } else if (specifiers) {
          for (const specifier of specifiers) {
            if (
              specifier.type === "ExportSpecifier" &&
              specifier.exported.type === "Identifier"
            ) {
              // export { foo, baz as bar  }
              result.push(specifier.exported.name);
            }
          }
        }
      } else if (node.type === "ExportDefaultDeclaration") {
        result.push("default");
      }
    }
  }

  return result;
}
