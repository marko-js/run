import assert from "assert";

import {
  filePagePath,
  pagePathname,
  patchFilePath,
  patchPathname,
} from "../patch-url";

describe("patch URL", () => {
  it("puts a page's patch on run's server at its path with a final `!`", () => {
    for (const [page, patch] of [
      ["/about", "/about!"],
      ["/", "/!"],
      ["/blog/", "/blog/!"],
    ]) {
      assert.equal(patchPathname(page), patch);
      assert.equal(pagePathname(patch), page);
    }
    assert.equal(pagePathname("/about"), "/about");
  });

  it("puts a page's patch on a static host in its file, at its path with `.js`", () => {
    for (const [page, file] of [
      ["/", "/index.js"],
      ["/blog", "/blog.js"],
      ["/blog/", "/blog/index.js"],
    ]) {
      assert.equal(patchFilePath(page), file);
      assert.equal(filePagePath(file), page);
    }
    // A URL that is no patch file, as an edge's own redirect.
    assert.equal(filePagePath("/login"), "/login");
  });
});
