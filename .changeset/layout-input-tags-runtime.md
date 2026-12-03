---
"@marko/run": patch
---

Type-check a `+layout` in a Marko 6 app again where its template's type reads its input (a `<return>` of it, or any layout with `@marko/language-tools` before 2.8), which reported `Type 'Input' recursively references itself as a base type`.
