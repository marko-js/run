---
"@marko/run": patch
"@marko/run-adapter-static": patch
---

Add the experimental `patches` option: links and forms to the app's routes update the live page from the page's patch, at its path with a final `!`, instead of loading a new document. The option is opt-in and needs a Marko release with patch support. The static adapter writes each page's patch beside its HTML, at its path with `.js`.
