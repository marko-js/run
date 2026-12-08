import fs from "fs";

import { steps as navigation } from "../patches-navigation/test.config";

// A link patches the page from the patch file the static build wrote beside its HTML.
export { skip_dev, skip_preview } from "../patches-navigation/test.config";

const out = new URL("./dist/public/", import.meta.url);
export const steps = [
  ...navigation,
  // Routes with no page are written as HTML, and with no patch file.
  () => {
    for (const route of ["own", "custom"]) {
      if (!fs.existsSync(new URL(`${route}.html`, out))) {
        throw new Error(`/${route} was not written.`);
      }
      if (fs.existsSync(new URL(`${route}.js`, out))) {
        throw new Error(`/${route} has a patch file.`);
      }
    }
  },
];
