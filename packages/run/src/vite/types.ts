import type { Options as MarkoViteOptions } from "@marko/vite";
import type { InlineConfig, Plugin, ResolvedConfig, UserConfig } from "vite";

import type {
  HttpVerb,
  RoutableFileType,
  RoutableFileTypes,
} from "./constants";
import type { SpawnedServer } from "./utils/server";

export type { HttpVerb, RoutableFileType };

export type StartServer = (port?: number) => Promise<void>;

export interface AdapterConfig {
  root: string;
  isBuild: boolean;
  [name: PropertyKey]: any;
}

export interface StartOptions {
  cwd: string;
  args: string[];
  port?: number;
  envFile?: string;
}

export interface StartDevOptions extends StartOptions {}

export interface StartPreviewOptions extends StartOptions {
  dir: string;
  entry?: string;
}

export interface Adapter {
  readonly name: string;
  plugins?(event: {
    root: string;
    command: "dev" | "build";
    entry: string | undefined;
  }): Promise<Plugin[] | undefined> | Plugin[] | undefined;
  configure?(config: AdapterConfig): void;
  pluginOptions?(options: Options): Promise<Options> | Options | undefined;
  viteConfig?(config: UserConfig): Promise<UserConfig> | UserConfig | undefined;
  getEntryFile?(): Promise<string> | string;
  startDev?(event: {
    entry: string | undefined;
    config: InlineConfig;
    options: StartDevOptions;
  }): Promise<SpawnedServer> | SpawnedServer;
  startPreview?(event: {
    entry: string | undefined;
    options: StartPreviewOptions;
  }): Promise<SpawnedServer> | SpawnedServer;
  buildEnd?(event: {
    config: ResolvedConfig;
    routes: BuiltRoutes;
    builtEntries: string[];
    sourceEntries: string[];
    /** Where a patch build has each page's patch, for an adapter that writes them; absent without `patches`. */
    patches?: PatchUrls;
  }): Promise<void> | void;
  typeInfo?(writer: (data: string) => void): Promise<string> | string;
  runtimeInclude?(): Promise<string | undefined> | string | undefined;
  routesGenerated?(event: {
    routes: BuiltRoutes;
    virtualFiles: Map<string, string>;
    meta: RouteGenerationData;
  }): Promise<void> | void;
  isEntryTemplate?(event: { template: string; importer: string }): boolean;
}

/** Where a page's patch is: at its URL on run's server, or in its file on a static host. */
export interface PatchUrls {
  /** The path of the page's patch on run's server: its path with a final `!`. */
  patchPathname(pathname: string): string;
  /** The static host's file of the page's patch: its path with `.js`, or `index.js` after a final `/`. */
  patchFilePath(pathname: string): string;
  /** The page whose patch is the static host's file at `pathname`, or `pathname` itself where it names none. */
  filePagePath(pathname: string): string;
}

export interface RouterOptions {
  trailingSlashes:
    | "Ignore"
    | "RedirectWithout"
    | "RedirectWith"
    | "RewriteWithout"
    | "RewriteWith";
}

export interface MarkoRunOptions extends Partial<RouterOptions> {
  routesDir?: string;
  emitRoutes?(routes: Route[]): void | Promise<void>;
  adapter?: Adapter | null;
  /**
   * Links and forms to pages update the live page from its patch, at the
   * page's path with a final `!`, so no route segment or public file may end
   * in `!`; the static adapter writes it as a `.js` file beside the page's
   * HTML. A GET link to a route with no page patches where it redirects.
   * Anything that isn't a patch loads as a document, and `rel="external"`
   * leaves a link or form to the browser.
   * @experimental The patch protocol may change in a minor release.
   */
  patches?: boolean;
}

export type Options = MarkoRunOptions & MarkoViteOptions;

export interface Route {
  key: string;
  index: number;
  path: PathInfo;
  layouts: RoutableFile[];
  middleware: RoutableFile[];
  meta?: RoutableFile;
  handler?: RoutableFile;
  page?: RoutableFile;
  templateFilePath?: string;
}

export interface PathInfo {
  id: string;
  path: string;
  segments: string[];
  params?: Record<string, number | null>;
  isEnd?: boolean;
}

export interface SpecialRoutes {
  [RoutableFileTypes.NotFound]?: Route;
  [RoutableFileTypes.Error]?: Route;
}

export interface RoutableFile {
  id: string;
  name: string;
  type: RoutableFileType;
  filePath: string;
  verbs?: HttpVerb[];
}

export type BuiltRoutes = {
  list: Route[];
  special: SpecialRoutes;
  middleware: RoutableFile[];
};

export interface PackageData {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface RouteGenerationData {
  buildTime: number;
  renderTime: number;
}

export interface ExplorerData {
  meta: RouteGenerationData;
  routes: Record<string, Route>;
  files: Record<string, string>;
}

export interface ExternalRoutes {
  name: string;
  routes: {
    path: string;
    entryFile: string;
    verbs: HttpVerb[];
  }[];
}
