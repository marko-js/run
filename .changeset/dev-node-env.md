---
"@marko/run": patch
"@marko/run-adapter-node": patch
---

Fix `marko-run dev` with the Node adapter's middleware when `NODE_ENV` is a name of your own, such as `staging`. Every request failed, because the adapter took it for a production server.
