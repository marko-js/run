import fs from "fs";
import path from "path";

const POSIX_SEP = "/";
const WINDOWS_SEP = "\\";
export const normalizePath =
  path.sep === WINDOWS_SEP
    ? (id: string) => id.replace(/\\/g, POSIX_SEP)
    : (id: string) => id;

/** Each file and directory in `dir`, as a URL path from `/`; none where `dir` is missing. */
export function readUrlPaths(dir: string) {
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { recursive: true, encoding: "utf8" })
        .map((file) => "/" + normalizePath(file))
    : [];
}
