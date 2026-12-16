/// <reference types="marko" />

import {
  FormDataParseError,
  MaxFilesExceededError,
  MaxFileSizeExceededError,
  MaxPartsExceededError,
  MaxTotalSizeExceededError,
  MultipartParseError,
  parseFormData,
} from "@remix-run/form-data-parser";

import { httpVerbs } from "../vite/constants";
import type {
  Awaitable,
  RouteHandler,
  RouteHandlerResult,
} from "./legacy-types";
import { pagePathname, patchPathname } from "./patch-url";
import thenable from "./thenable";
import type {
  Context,
  FormBodyValidatorOptions,
  HandlerFunction,
  HandlerOptions,
  HttpVerb,
  HttpVerbOrAll,
  JsonBodyValidatorOptions,
  NextFunction,
  NormalizedHandler,
  NormalizedHandlerOptions,
  Platform,
  RouteMatch,
  Validator,
} from "./types";
import { href } from "./url-builder";

export { getMetaDataLookup as normalizeMeta } from "../vite/utils/meta-data";
export { pagePathname } from "./patch-url";

// Registered rather than unique: a build can load more than one copy of this
// module, and the sentinels must compare equal across all of them.
export const NotHandled: typeof MarkoRun.NotHandled = Symbol.for(
  "Run.Response.NotHandled",
) as any;
export const NotMatched: typeof MarkoRun.NotMatched = Symbol.for(
  "Run.Response.NotMatched",
) as any;

const parentContextLookup = new WeakMap<Request, Context>();

const pageResponseInit = {
  status: 200,
  headers: { "content-type": "text/html;charset=UTF-8" },
};
const patchResponseInit = {
  status: 200,
  headers: { "content-type": "text/javascript;charset=UTF-8" },
};

globalThis.MarkoRun ??= {
  NotHandled,
  NotMatched,
};

globalThis.Run ??= {
  href,
  ALL: createDefineHandler("ALL"),
  ...Object.fromEntries(
    httpVerbs.map((v) => {
      const verb = v.toUpperCase() as HttpVerb;
      return [v.toUpperCase(), createDefineHandler(verb)];
    }),
  ),
} as any;

type Rendered = ReturnType<Marko.Template["render"]> & AsyncIterable<string>;

// Registry key for the raw render carried on a page `Response`; also read by
// `adapter/middleware`, which is bundled separately.
const kRender = Symbol.for("@marko/run.render");

// Marks an error as a client fault; `call()` answers with a bare response of
// this status instead of letting it surface as a server error.
const kErrorStatus = Symbol.for("@marko/run.errorStatus");

let toReadable = (rendered: Rendered): ReadableStream<Uint8Array> => {
  toReadable = (rendered as any).toReadable
    ? (rendered) => rendered.toReadable!()
    : (rendered) => {
        let cancelled = false;
        return new ReadableStream({
          async start(ctrl) {
            const encoder = new TextEncoder();
            try {
              for await (const chunk of rendered) {
                if (cancelled) {
                  return;
                }
                ctrl.enqueue(encoder.encode(chunk));
              }
              ctrl.close();
            } catch (err) {
              if (!cancelled) {
                ctrl.error(err);
              }
            }
          },
          cancel() {
            cancelled = true;
          },
        });
      };
  return toReadable(rendered);
};

export function createContext(
  route: RouteMatch | null,
  request: Request,
  platform: Platform,
  url: URL = new URL(request.url),
  // A patch build's request: its kind (never stale: the router answers that)
  // and the app template whose patch the page takes.
  patch?: {
    kind: PatchRequestKind | undefined;
    app: Marko.Template;
  },
): Context {
  const context: Context = {
    route: route?.path || "",
    method: request.method as HttpVerb,
    meta: route?.meta || {},
    body:
      route &&
      request.body &&
      (route.options.json?.validator || route.options.form?.validator)
        ? thenable(() => readBody(route, context))
        : undefined,
    data: {},
    url,
    request,
    // Marko 6 reads it as `$global.signal` and stops the render when it aborts.
    signal: request.signal,
    platform,
    parent: parentContextLookup.get(request),
    serializedGlobals: {
      params: true,
      url: true,
    },
    get params() {
      const value = route
        ? route.options.params
          ? route.options.params(route.params as Record<string, any>)
          : route.params
        : {};
      Object.defineProperty(context, "params", {
        configurable: true,
        enumerable: true,
        value,
      });
      return value;
    },
    get search() {
      const search = searchParamsToObject(url.searchParams);
      const value = route?.options.search
        ? route.options.search(search)
        : search;
      Object.defineProperty(context, "search", {
        configurable: true,
        enumerable: true,
        value,
      });
      return value;
    },
    async fetch(resource, init) {
      const request = new Request(
        typeof resource === "string" ? new URL(resource, url) : resource,
        init,
      );

      parentContextLookup.set(request, context);
      return (
        (await globalThis.__marko_run__.fetch(request, platform)) ||
        new Response(null, { status: 404 })
      );
    },
    render(template, input, init) {
      // A patch build answers a patch request for its app with frames that
      // update the live document; any other render is a document.
      const patchKind = patch?.app === template && patch.kind;
      if (init) {
        // Merged rather than replaced: a caller-supplied init keeps the HTML
        // content-type and 200 status unless it names its own.
        const headers = new Headers(init.headers);
        if (patchKind || !headers.has("content-type")) {
          headers.set(
            "content-type",
            (patchKind ? patchResponseInit : pageResponseInit).headers[
              "content-type"
            ],
          );
        }
        init = { status: 200, ...init, headers };
      } else {
        init = patchKind ? patchResponseInit : pageResponseInit;
      }

      if (context.method === "HEAD") {
        // HEAD skips the render, so nothing awaits the promises handed to it.
        catchUnhandledRejections(context.data);
        catchUnhandledRejections(input);
        return new Response(null, init);
      }

      const renderInput = {
        ...input,
        $global: context as unknown as Marko.Global,
      };
      const rendered = patchKind
        ? (template as PatchTemplate<typeof template>).patch(
            renderInput,
            request.headers,
            request.method,
          )
        : template.render(renderInput);

      // Older/custom renders that cannot be iterated directly go through
      // `toReadable`.
      if (!(Symbol.asyncIterator in (rendered as object))) {
        return new Response(toReadable(rendered), init);
      }

      // Created eagerly so marko attaches its error handling now: a lazy body
      // nobody reads (a HEAD request) would otherwise throw uncaught.
      const iterator = rendered[Symbol.asyncIterator]();
      const response = new Response(toResponseBody(iterator), init);
      // Lets the node adapter write the HTML strings straight to the socket.
      // `body` pins the stream, since `clone()` drains the single-use render.
      (response as any)[kRender] = {
        render: { [Symbol.asyncIterator]: () => iterator },
        body: response.body,
      };
      return response;
    },
    redirect(to, status = 302) {
      if (typeof status !== "number") {
        throw new RangeError(`Invalid status code ${status}`);
      } else if (
        status < 301 ||
        status > 308 ||
        (status > 303 && status < 307)
      ) {
        throw new RangeError(`Invalid status code ${status}`);
      }
      return new Response(null, {
        status,
        headers: {
          location: (typeof to === "string" ? new URL(to, url) : to).href,
        },
      });
    },
    back(fallback = "/", status) {
      const referer = URL.parse(request.headers.get("referer") || "");
      return context.redirect(
        referer?.origin === url.origin ? referer : fallback,
        status,
      );
    },
  };
  return context;
}

export function render<T>(
  context: Context,
  template: Marko.Template<T>,
  input: T,
  data?: Record<string, unknown>,
) {
  if (data) {
    Object.assign(context.data, data);
  }
  return context.render(template, input);
}

/**
 * A patch request's response as the router takes it, once its handlers and
 * middleware ran: its redirect as `patchRedirect` answers it, and any other
 * answer with the caching and cross-origin headers marko's `patchResponseHeaders`
 * sets over the route's. Every answer keeps its own type, which `render` gave the app's patch.
 */
export function patchResponse(
  response: Response | undefined,
  request: Request,
  patchKind: PatchRequestKind,
  patchResponseHeaders: (
    kind: PatchRequestKind,
    response: Headers,
  ) => Record<string, string>,
) {
  if (!response) return response;
  const redirect = patchRedirect(response, request);
  // The in-band answer is the router's own.
  if (redirect?.status === 202) {
    redirect.headers.set("cross-origin-resource-policy", "same-origin");
    return redirect;
  }
  response = redirect || response;
  const added = patchResponseHeaders(patchKind, response.headers);
  for (const name in added) {
    if (name === "content-type") continue;
    try {
      response.headers.set(name, added[name]);
    } catch {
      // A response another fetch gave (a proxied page) has fixed headers.
      response = new Response(response.body, response);
      response.headers.set(name, added[name]);
    }
  }
  return response;
}

/** Warn in development when a handler's answer reaches the POST fallback. */
export function checkPatchAnswer(
  response: Response | undefined,
  request: Request,
) {
  if (!response || request.method !== "POST") return;
  const { status, headers } = response;
  if (
    status === 204 ||
    status === 205 ||
    ((status === 202 || followedRedirects.has(status)) &&
      headers.get("location")) ||
    (response.body && /^\w+\/javascript\b/i.test(headers.get("content-type")!))
  )
    return;

  console.warn(
    status >= 500
      ? `POST ${request.url} answered a patch request with ${status} without a patch. The router keeps the page to avoid running the handler twice. Return a patch to show the error.`
      : `POST ${request.url} answered a patch request with neither a patch nor a redirect, so the router submits the form again natively, which can run its handler twice. A route the router patches must answer with a patch or a redirect, or its form can opt out with rel="external".`,
  );
}

/** Warn in development when a param's value ends a route's own path in `!`. */
export function checkRoutePath(route: RouteMatch | null, { pathname }: URL) {
  const page = pagePathname(pathname);
  if (route && page !== pathname) {
    console.warn(
      `${pathname} ends in \`!\`, which a patch build's patch URLs end in, so some requests for it get the patch of ${page} instead. Link to it as ${page}%21, or turn off \`patches\`.`,
    );
  }
}

/**
 * The answer to a redirect, or nothing for any other response. A 307 or 308 within the
 * origin, which keeps the request's method and body, targets its page's patch URL, as
 * the request did, so the fetch follows it (losing a fragment). Any other is answered
 * in-band: a 202 naming its `location` (resolved, its fragment kept) for the router to
 * follow as the same navigation, a patch within the origin and a document load
 * elsewhere, which a 301 keeps the caching of and is otherwise never stored. Both keep
 * the redirect's other headers (a sign-out's cookies) but its body's length. A redirect
 * to a scheme other than http(s) is left as it is: neither a fetch nor a browser follows it.
 */
function patchRedirect(response: Response, request: Request) {
  const { status } = response;
  const location =
    followedRedirects.has(status) && response.headers.get("location");
  if (!location) return;
  const target = new URL(location, request.url);
  if (!/^https?:$/.test(target.protocol)) return;
  const follow = status > 306 && target.origin === new URL(request.url).origin;
  if (follow) target.pathname = patchPathname(target.pathname);
  response = new Response(null, {
    status: follow ? status : 202,
    headers: response.headers,
  });
  response.headers.set("location", target.href);
  response.headers.delete("content-length");
  if (!follow && (status !== 301 || !response.headers.has("cache-control"))) {
    response.headers.set("cache-control", "no-store");
  }
  return response;
}

const followedRedirects = new Set([301, 302, 303, 307, 308]);

// Typed here until the published Marko types declare `patch`, its
// `PatchRequestKind` (what `patchRequestKind` reads) and `patchResponseHeaders`.
type PatchRequestKind = "patch" | "stale";
type PatchTemplate<T extends Marko.Template<any>> = T & {
  patch: (
    input: Parameters<T["render"]>[0],
    headers?: Headers,
    method?: string,
  ) => ReturnType<T["render"]>;
};

const handlerMethod = new WeakMap<HandlerFunction, HttpVerb | false>();

type NextDataFunction = (data?: Record<string, unknown>) => Response;

export async function call(
  handler: HandlerFunction,
  next: NextFunction,
  context: Context,
  data?: Record<string, unknown>,
): Promise<Response> {
  let response!: RouteHandlerResult;

  if (data) {
    Object.assign(context.data, data);
  }

  let method = handlerMethod.get(handler);
  if (method === undefined) {
    handlerMethod.set(
      handler,
      (method =
        "verb" in handler && handler.verb !== "ALL"
          ? (handler.verb as HttpVerb)
          : false),
    );
  }

  if (method && method !== context.method) {
    // HEAD is served by the auto-generated head<N> entry, which delegates to
    // get<N> and suppresses the body.  call() must not then skip GET-stamped
    // handlers when context.method is "HEAD"; an explicit HEAD export gets its
    // own entry so there is no risk of double-running it.
    if (!(method === "GET" && context.method === "HEAD")) {
      return (next as any as NextDataFunction)(data);
    }
  }

  if (!process.env.NODE_ENV || process.env.NODE_ENV === "development") {
    let nextCallCount = 0;
    let didThrow = false;
    try {
      response = await handler(context, ((d) => {
        nextCallCount++;
        return next(d);
      }) as NextFunction);
    } catch (error) {
      didThrow = true;
      if (error == null) {
        throw NotHandled;
      } else if (error instanceof Response) {
        return error;
      } else if (typeof error === "object" && kErrorStatus in error) {
        return new Response(null, { status: (error as any)[kErrorStatus] });
      }
      throw error;
    } finally {
      if (!response && !didThrow && nextCallCount > 0) {
        console.warn(
          `Handler '${handler.name}' called its next function but no response was returned. ` +
            "This will cause the next function to be called again which is wasteful. " +
            "Either return or throw the result of calling `next`, return or throw a " +
            "new Response object or finally `throw null` to skip handling the request",
        );
      } else if (nextCallCount > 1) {
        console.warn(
          `Handler '${handler.name}' called its next function more than once. ` +
            "Make sure this is intentional because it is inefficient.",
        );
      }
    }

    if (
      response &&
      response !== NotHandled &&
      response !== NotMatched &&
      !(response instanceof Response)
    ) {
      // Left alone this reaches the adapter, which fails reading `headers`
      // off it and names its own internals rather than the handler.
      throw new Error(
        `${handler.name ? `Handler '${handler.name}'` : "A handler"} for ${context.method} ${context.route} returned a value of type "${typeof response}" instead of a Response. ` +
          "Return `Response.json(value)` to send JSON, return a `new Response(...)`, or call `next()` to continue.",
      );
    }
  } else {
    try {
      response = await handler(context, next);
    } catch (error) {
      if (error == null) {
        throw NotHandled;
      } else if (error instanceof Response) {
        return error;
      } else if (typeof error === "object" && kErrorStatus in error) {
        return new Response(null, { status: (error as any)[kErrorStatus] });
      }
      throw error;
    }
  }

  if (response === null || response === NotMatched || response === NotHandled) {
    throw response || NotMatched;
  }
  return response || (next as any as NextDataFunction)(data);
}

// The elements behind a composed handler, so the options merge can gate each
// by its own verb stamp. Keyed off-object: the closure is stamped by callers
// and the elements are not part of its public shape.
const composedItems = new WeakMap<HandlerFunction, HandlerFunction[]>();

export function compose(handlers: HandlerFunction[]): HandlerFunction {
  const len = handlers.length;
  if (!len) {
    return createPassthroughHandler();
  }
  if (len === 1) {
    return handlers[0];
  }
  const composed: HandlerFunction = (context, next) => {
    let i = 0;
    return (function nextHandler(data) {
      return i < len
        ? call(handlers[i++], nextHandler, context, data)
        : (next as any as NextDataFunction)(data);
    })();
  };
  composedItems.set(composed, handlers);
  return composed;
}

export function normalizeHandler(
  obj: RouteHandler | RouteHandler[] | Promise<RouteHandler | RouteHandler[]>,
  verb?: string,
): RouteHandler {
  if (typeof obj === "function") {
    assertExportedVerb(obj, verb);
    return obj;
  } else if (Array.isArray(obj)) {
    for (const handler of obj) {
      if (typeof handler !== "function") {
        // Left alone, an object element crashes on the first request and a
        // primitive trips the `in` probe below with an opaque TypeError.
        throw new Error(
          `Expected every element of the ${verb ? `${verb} export of a handler` : "middleware default export"} to be a function, but one was ${typeof handler}`,
        );
      }
      assertExportedVerb(handler, verb);
    }
    return compose(obj as HandlerFunction[]) as RouteHandler;
  } else if (obj instanceof Promise) {
    const promise = obj.then((value) => {
      fn = normalizeHandler(value, verb);
    });
    // The rejection still reaches whoever calls the handler; this only keeps
    // it from surfacing as unhandled before the first call.
    promise.catch(passthrough);
    let fn: RouteHandler = async (context, next) => {
      await promise;
      return fn(context, next);
    };
    return (context, next) => fn(context, next);
  } else if (obj) {
    // Verb discovery goes by export name alone, so a truthy non-function
    // would register the route and then quietly answer 204.
    throw new Error(
      `Expected the ${verb ? `${verb} export of a handler` : "middleware default export"} to be a function or array of functions, but it was ${typeof obj}`,
    );
  }
  return passthrough;
}

export function assertHandlerVerb(
  verb: HttpVerbOrAll,
  handler: HandlerFunction,
) {
  if ("verb" in handler && handler.verb !== verb) {
    throw new Error(
      `Expected verb ${verb} but handler was defined with Run.${handler.verb}`,
    );
  }
}

export function normalizeValidator<T>(validator: Validator<T> | undefined) {
  if (!isValidator(validator)) {
    // Anything else means no validator. Wrapping it would not throw here but
    // on the first validation, which is a far more confusing place.
    return undefined;
  }
  if (typeof validator === "function") {
    return validator;
  }
  return (input: T) => {
    const result = validator["~standard"].validate(input);
    if (result instanceof Promise) {
      throw new TypeError("Schema validation must be synchronous");
    }
    return result.issues ? [input, result.issues] : [result.value, undefined];
  };
}

const defaultMaxBytes = 1024 * 1024;
const defaultMaxParts = 1000;
const defaultMaxFiles = 20;

type MergeOptionsInput =
  | NormalizedHandler<Context, "ALL", any, HandlerOptions>
  | HandlerFunction
  | HandlerOptions;

// Merges without defaulting or normalizing, so intermediate merges (a
// handler's own options) stay exactly what was declared and only the final
// per-route merge materializes defaults. Never writes into its inputs — the
// first source is often a `+middleware` options object shared across routes.
// With a `verb`, inputs stamped with a verb that would not run for it are
// skipped; GET-stamped inputs still apply to HEAD, mirroring `call()`.
export function mergeOptions(items: MergeOptionsInput[], verb?: HttpVerb) {
  const merged: HandlerOptions = {};
  for (const item of items) {
    let options: HandlerOptions;
    if (typeof item === "object") {
      options = item;
    } else if ("options" in item) {
      if (verb && item.verb) {
        const itemVerb = item.verb as HttpVerbOrAll;
        if (
          itemVerb !== "ALL" &&
          itemVerb !== verb &&
          !(itemVerb === "GET" && verb === "HEAD")
        ) {
          continue;
        }
      }
      options = item.options;
    } else {
      const composed = composedItems.get(item);
      if (!composed) continue;
      options = mergeOptions(composed, verb);
    }
    for (const k in options) {
      const key = k as keyof typeof options;
      let option: unknown = options[key];
      // A bare validator merges with an options object instead of replacing
      // it, matching the documented middleware/handler option merging.
      if ((key === "json" || key === "form") && isValidator(option)) {
        option = { validator: option };
      }
      const prev = merged[key];
      // A key explicitly present with a falsy value overrides the inherited
      // one — different from the key being absent, which leaves it alone.
      merged[key] = (
        option && typeof option === "object" && prev && typeof prev === "object"
          ? { ...prev, ...option }
          : option
      ) as any;
    }
  }
  return merged;
}

export function normalizeOptions(
  verb: HttpVerb,
  ...items: MergeOptionsInput[]
) {
  const merged = mergeOptions(items, verb);

  const result = {
    params: normalizeValidator(merged.params),
    search: normalizeValidator(merged.search),
  } as NormalizedHandlerOptions;

  if (merged.json) {
    const { maxBytes = defaultMaxBytes, validator } = isValidator(merged.json)
      ? { validator: merged.json }
      : typeof merged.json === "object"
        ? merged.json
        : // Any other truthy value — `json: true` in an untyped project —
          // keeps the default limits; the body is only read once a
          // validator is merged in.
          ({} as JsonBodyValidatorOptions);
    result.json = {
      maxBytes,
      validator: normalizeValidator(validator),
    };
  }

  if (merged.form) {
    const {
      maxBytes,
      maxFiles = defaultMaxFiles,
      maxFileBytes = defaultMaxBytes,
      maxParts = defaultMaxParts,
      onFile,
      validator,
    } = isValidator(merged.form)
      ? { validator: merged.form }
      : typeof merged.form === "object"
        ? merged.form
        : ({} as FormBodyValidatorOptions<Context>);
    result.form = {
      maxBytes: maxBytes ?? maxFiles * maxFileBytes,
      maxFileBytes,
      maxFiles,
      maxParts,
      onFile,
      validator: normalizeValidator(validator),
    };
  }

  return result;
}

export function stripResponseBodySync(response: Response): Response {
  return response.body ? new Response(null, response) : response;
}

export function stripResponseBody(
  response: Awaitable<Response>,
): Awaitable<Response> {
  return "then" in response
    ? response.then(stripResponseBodySync)
    : stripResponseBodySync(response);
}

export function passthrough() {}

export function noContent() {
  return new Response(null, {
    status: 204,
  });
}

// A lazy body, so constructing the `Response` pulls nothing and the node adapter
// can take the render instead (see `kRender`). Must stay `iterator`'s only reader.
function toResponseBody(
  iterator: AsyncIterator<string>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>(
    {
      // `next()` does not always return a promise, and a rejected `pull`
      // errors the stream, which is what the failure should do anyway.
      async pull(ctrl) {
        const { done, value } = await iterator.next();
        if (done) ctrl.close();
        else ctrl.enqueue(encoder.encode(value));
      },
      async cancel(reason) {
        // An abandoned render's cleanup failure has nowhere to surface, and
        // unhandled it would take the process down on a mid-render disconnect.
        try {
          await iterator.return?.(reason);
        } catch {
          // ignored
        }
      },
    },
    { highWaterMark: 0 },
  );
}

function catchUnhandledRejections(values: unknown) {
  if (values && typeof values === "object") {
    for (const value of Object.values(values)) {
      if (typeof (value as PromiseLike<unknown>)?.then === "function") {
        (value as PromiseLike<unknown>).then(undefined, () => {});
      }
    }
  }
}

function searchParamsToObject(params: Iterable<[string, any]>) {
  const obj: Record<string, any> = {};
  for (const [key, value] of params) {
    if (Object.hasOwn(obj, key)) {
      const prev = obj[key];
      if (Array.isArray(prev)) prev.push(value);
      else obj[key] = [prev, value];
    } else {
      // Defined rather than assigned so keys like `__proto__` stay plain data.
      Object.defineProperty(obj, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return obj;
}

// `a` parses the same as `a=`; spelling out the `=` keeps parse time linear.
// The leading `&` stops `URLSearchParams` from stripping a `?` from the first key.
function parseUrlEncoded(body: string) {
  return new URLSearchParams(
    "&" + body.replace(/(^|&)([^&=]+)(?=&|$)/g, "$1$2="),
  );
}

// Failures here are the client's fault, so they throw status-stamped errors
// (see `kErrorStatus`) instead of surfacing as server errors.
async function readBodyWithLimit(request: Request, maxBytes: number) {
  // One per request: a streaming decoder holds a partial character between reads.
  const decoder = new TextDecoder("utf-8", { fatal: true });

  if (maxBytes < 0) {
    return decodeBody(decoder, await request.arrayBuffer());
  }

  const contentLength = request.headers.get("content-length");

  if (contentLength !== null && Number(contentLength) > maxBytes) {
    throw clientError("Request body too large", 413);
  }

  if (!request.body) {
    throw clientError("Missing request body", 400);
  }

  const reader = request.body.getReader();
  let text = "";
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        throw clientError("Request body too large", 413);
      }

      text += decodeBody(decoder, value, true);
    }
  } catch (error) {
    // The rest of the upload would otherwise hold the connection open.
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  // Flushes, rejecting a character cut off at the end.
  return text + decodeBody(decoder);
}

// Fatal decode, so malformed UTF-8 is a client error rather than U+FFFD noise.
function decodeBody(
  decoder: TextDecoder,
  bytes?: AllowSharedBufferSource,
  stream = false,
) {
  try {
    return decoder.decode(bytes, { stream });
  } catch (error) {
    throw clientError("Invalid request body encoding", 400, error);
  }
}

// The `Content-Type` media type, normalized per RFC 9110: parameters dropped,
// case-insensitive. `undefined` when the request carries no content type.
function getMediaType(request: Request) {
  return request.headers
    .get("Content-Type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
}

// Stamps the thrown error itself when there is one, keeping its message and
// stack; `message` describes the failure for everything else.
function clientError(message: string, status: number, thrown?: unknown) {
  const error = thrown instanceof Error ? thrown : new Error(message);
  (error as any)[kErrorStatus] = status;
  return error;
}

// An option without a validator only contributes limits, so it does not
// accept its media type here — the same as if it were never declared.
async function readBody(route: RouteMatch, context: Context) {
  const { request } = context;
  const mediaType = getMediaType(request);
  if (route.options.json?.validator && mediaType === "application/json") {
    const { maxBytes = defaultMaxBytes, validator } = route.options.json;
    let json;
    try {
      json = JSON.parse(await readBodyWithLimit(request, maxBytes));
    } catch (error) {
      if (typeof error === "object" && error && kErrorStatus in error)
        throw error;
      throw clientError("Invalid JSON body", 400, error);
    }
    return validator(json);
  }
  const isMultipart = mediaType === "multipart/form-data";
  if (
    !route.options.form?.validator ||
    !(isMultipart || mediaType === "application/x-www-form-urlencoded")
  ) {
    throw clientError("Unsupported content type", 415);
  }
  const {
    maxParts = defaultMaxParts,
    maxFiles = defaultMaxFiles,
    maxFileBytes = defaultMaxBytes,
    maxBytes = maxFiles * maxFileBytes,
    onFile,
    validator,
  } = route.options.form;
  let data;
  try {
    data = searchParamsToObject(
      isMultipart
        ? await parseFormData(
            request,
            {
              maxParts,
              maxFiles,
              maxFileSize: maxFileBytes,
              maxTotalSize: maxBytes,
            },
            onFile ? (file) => onFile!(context, file) : undefined,
          )
        : parseUrlEncoded(await readBodyWithLimit(request, maxBytes)),
    );
  } catch (error) {
    if (
      error instanceof MaxFilesExceededError ||
      error instanceof MaxFileSizeExceededError ||
      error instanceof MaxPartsExceededError ||
      error instanceof MaxTotalSizeExceededError
    ) {
      throw clientError("Request body too large", 413, error);
    }
    if (
      error instanceof FormDataParseError ||
      error instanceof MultipartParseError
    ) {
      throw clientError("Invalid form body", 400, error);
    }
    // Anything else — an `onFile` handler failure, a thrown `Response` — is
    // not a malformed-body case and keeps its meaning.
    throw error;
  }
  return validator!(data);
}

// A handler whose verb disagrees with its export never runs — the runtime gates
// on the handler's own verb and answers 204. `Run.ALL` passes any method.
function assertExportedVerb(
  handler: RouteHandler | HandlerFunction,
  verb?: string,
) {
  if (
    verb &&
    "verb" in handler &&
    handler.verb !== verb &&
    handler.verb !== "ALL"
  ) {
    throw new Error(
      `The ${verb} export of a handler was defined with Run.${handler.verb} — it would never run, since the runtime only invokes it for ${handler.verb} requests`,
    );
  }
}

function createDefineHandler<Verb extends HttpVerbOrAll>(verb: Verb) {
  return function define(
    optionsOrHandlers: HandlerOptions | HandlerFunction | HandlerFunction[],
    handlers: undefined | HandlerFunction | HandlerFunction[],
  ): NormalizedHandler<Context, HttpVerbOrAll, any, HandlerOptions> {
    let handler: NormalizedHandler<Context, HttpVerbOrAll, any, HandlerOptions>;

    if (typeof optionsOrHandlers === "function") {
      assertHandlerVerb(verb, optionsOrHandlers);
      const _fn = optionsOrHandlers;
      handler = ((ctx: Context, next: NextFunction) => _fn(ctx, next)) as any;
      handler.options = (_fn as any).options ?? {};
    } else if (Array.isArray(optionsOrHandlers)) {
      // A single-element array is the single function: the plain-function
      // path wraps before stamping, so the author's handler is never mutated.
      if (optionsOrHandlers.length === 1) {
        return define(optionsOrHandlers[0], handlers);
      }
      for (const h of optionsOrHandlers) assertHandlerVerb(verb, h);
      handler = compose(optionsOrHandlers) as any;
      handler.options = mergeOptions(optionsOrHandlers);
    } else if (typeof handlers === "function") {
      assertHandlerVerb(verb, handlers);
      const _fn = handlers;
      handler = ((ctx: Context, next: NextFunction) => _fn(ctx, next)) as any;
      handler.options = mergeOptions([_fn, optionsOrHandlers]);
    } else if (Array.isArray(handlers)) {
      if (handlers.length === 1) {
        return define(optionsOrHandlers, handlers[0]);
      }
      for (const h of handlers) assertHandlerVerb(verb, h);
      handler = compose(handlers) as any;
      handler.options = mergeOptions([...handlers, optionsOrHandlers]);
    } else {
      handler = createPassthroughHandler() as any;
      handler.options = mergeOptions([optionsOrHandlers]);
    }

    handler.verb = verb;

    return handler;
  };
}

// The object check comes first so the `in` probe never runs on a primitive,
// which throws.
function isValidator(option: unknown): option is Validator<any> {
  return (
    typeof option === "function" ||
    (typeof option === "object" && option !== null && "~standard" in option)
  );
}

function createPassthroughHandler(): HandlerFunction {
  return (_ctx, next) => next();
}
