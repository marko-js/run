---
"@marko/run": minor
---

(breaking) Options that an app passes to the Run plugin now win over those its adapter sets, such as `routesDir`. An adapter's `pluginOptions` are defaults, except that its `emitRoutes` runs as well as the app's.
