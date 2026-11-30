---
"@marko/run": patch
---

Type `$global.data` from a page's `POST` handler as `T | undefined` instead of `unknown` when the route has no other handler or middleware.
