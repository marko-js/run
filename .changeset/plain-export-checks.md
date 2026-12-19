---
"@marko/run": patch
---

Read a route handler's exports without loading `@marko/compiler`, which was imported only for its type checks of the parsed module.
