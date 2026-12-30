---
"@marko/run": patch
---

Answer with a 500 when a page fails before it starts sending, instead of closing the connection, so browsers no longer submit a form again.
