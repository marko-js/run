import { NotHandled, NotMatched, createContext, pagePathname, patchResponse, checkPatchAnswer, checkRoutePath } from "virtual:marko-run/runtime/internal";
import { PatchRequestKind, patchRequestKind, patchResponseHeaders } from "@marko/vite/patch";
import patchApp from "./dist/.marko-run/__marko-run__app.marko";
import { get1, get1_options, head1, head1_options } from "virtual:marko-run/__marko-run__index.js";
import { get2, get2_options, head2, head2_options } from "virtual:marko-run/__marko-run__about.js";
import { get3, get3_options, head3, head3_options } from "virtual:marko-run/__marko-run__sw.js.js";
import { put4, put4_options } from "virtual:marko-run/__marko-run__api.js";

globalThis.__marko_run__ = { match, fetch, invoke };
    
export function match(method, pathname) {
	// A patch URL routes as its page.
	pathname = pagePathname(pathname);
	return match_internal(method, pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname)
};

function match_internal(method, pathname) {
  const len = pathname.length;
	try {
		switch (method) {
			case 'GET':
			case 'get': {
				if (len === 1) return { handler: get1, path: "/", params: {}, options: get1_options, meta: {} };
				const i1 = pathname.indexOf('/', 1) + 1;
				if (!i1 || i1 === len) {
					switch (pathname.slice(1, i1 ? -1 : len)) {
						case "about": return { handler: get2, path: "/about", params: {}, options: get2_options, meta: {} };
						case "sw.js": return { handler: get3, path: "/sw.js", params: {}, options: get3_options, meta: {} };
					}
				}
				return null;
			}
			case 'HEAD':
			case 'head': {
				if (len === 1) return { handler: head1, path: "/", params: {}, options: head1_options, meta: {} };
				const i1 = pathname.indexOf('/', 1) + 1;
				if (!i1 || i1 === len) {
					switch (pathname.slice(1, i1 ? -1 : len)) {
						case "about": return { handler: head2, path: "/about", params: {}, options: head2_options, meta: {} };
						case "sw.js": return { handler: head3, path: "/sw.js", params: {}, options: head3_options, meta: {} };
					}
				}
				return null;
			}
			case 'PUT':
			case 'put': {
				if (len > 1) {
					const i1 = pathname.indexOf('/', 1) + 1;
					if (!i1 || i1 === len) {
						if (pathname.slice(1, i1 ? -1 : len) === "api") return { handler: put4, path: "/api", params: {}, options: put4_options, meta: {} };
					}
				}
				return null;
			}
		}
	} catch (error) {
		// A malformed percent-escape is an invalid URI: no route can match it.
		if (error instanceof URIError) return null;
		throw error;
	}
	return null;
}

export async function invoke(route, request, platform, url) {
	url ??= new URL(request.url);
	const page = pagePathname(url.pathname);
	if (page === url.pathname) return invoke_internal(route, request, platform, url);
	const patchKind = patchRequestKind(request.headers);
	// A browser's own load or embed of a `!` URL (a reload, a `<script src>` on another site),
	// which its Fetch Metadata marks, has no kind: it gets the page at that path.
	if (!patchKind) {
		const { pathname } = url;
		return invoke_internal(match_internal(request.method, pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname), request, platform, url);
	}
	if (patchKind === PatchRequestKind.Stale) return new Response(null, { status: 412, headers: patchResponseHeaders(patchKind) });
	// Handlers read a patch's URL as its page's document's.
	url.pathname = page;
	request = new Request(url, request);
	const response = patchResponse(await invoke_internal(route, request, platform, url, patchKind), request, patchKind, patchResponseHeaders);
	if (import.meta.env.DEV) checkPatchAnswer(response, request);
	return response;
}

async function invoke_internal(route, request, platform, url, patchKind) {
	if (import.meta.env.DEV) checkRoutePath(route, url);
	if (route) {
		url ??= new URL(request.url);
		const { pathname } = url;
		if (pathname.length > 1 && pathname.endsWith('/')) {
			url.pathname = pathname.slice(0, -1);
			return Response.redirect(url);
		}
	}
	const context = createContext(route, request, platform, url, { kind: patchKind, app: patchApp });
	if (route) {
		try {
			const response = await route.handler(context);
			if (response) return response;
		} catch (error) {
			if (error === NotHandled) return;
			if (error !== NotMatched) throw error;
		}
	}

    return new Response(null, {
      status: 404,
    });
}

export async function fetch(request, platform) {
  try {
    const url = new URL(request.url);
    const { pathname } = url;
    const route = match(request.method, pathname);
    return await invoke(route, request, platform, url);
  } catch (error) {
    if (import.meta.env.DEV) {
      throw error;
    }
    return new Response(null, {
      status: 500
    });
  }
}