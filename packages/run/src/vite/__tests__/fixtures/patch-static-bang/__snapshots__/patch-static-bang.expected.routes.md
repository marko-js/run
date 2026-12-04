# Routes

## App
```marko
<!-- use tags -->

client import { patch, routeActs } from "@marko/vite/patch";
client import { router } from "virtual:marko-run/runtime/patch";
import Page0 from "../../src/routes/+page.marko" with { load: "render" };
import Page1 from "../../src/routes/about/+page.marko" with { load: "render" };

<script>router((signal, replay) => patch($global, signal, replay), /^(?:(\/|\/about))\/?$/, routeActs)</script>
<if=input.page<=0>
	<Page0/>
</>
<else>
	<Page1/>
</>
```
---

## Route ``index``
### Path: ``/``
### Handler
```js
import { render, stripResponseBody } from "virtual:marko-run/runtime/internal";
import page from "./dist/.marko-run/__marko-run__app.marko";

export const get1_options = {};
export const head1_options = {};

export function get1(context) {
	return render(context, page, { page: 0 });
}

export function head1(context) {
	return stripResponseBody(get1(context));
}
```
---
## Route ``about``
### Path: ``/about``
### Handler
```js
import { render, stripResponseBody } from "virtual:marko-run/runtime/internal";
import page from "./dist/.marko-run/__marko-run__app.marko";

export const get2_options = {};
export const head2_options = {};

export function get2(context) {
	return render(context, page, { page: 1 });
}

export function head2(context) {
	return stripResponseBody(get2(context));
}
```
---
## Route ``sw.js``
### Path: ``/sw.js``
### Handler
```js
import { normalizeHandler, call, normalizeOptions, noContent, stripResponseBody } from "virtual:marko-run/runtime/internal";
import { GET } from "./src/routes/`sw.js`/+handler.ts";

const getHandler = normalizeHandler(GET, 'GET');

export const get3_options = normalizeOptions('GET', getHandler);
export const head3_options = normalizeOptions('HEAD', getHandler);

export function get3(context) {
	return call(getHandler, noContent, context);
}

export function head3(context) {
	return stripResponseBody(get3(context));
}
```
---
## Route ``api``
### Path: ``/api``
### Handler
```js
import { normalizeHandler, call, normalizeOptions, noContent } from "virtual:marko-run/runtime/internal";
import { PUT } from "./src/routes/api/+handler.ts";

const putHandler = normalizeHandler(PUT, 'PUT');

export const put4_options = normalizeOptions('PUT', putHandler);

export function put4(context) {
	return call(putHandler, noContent, context);
}
```
