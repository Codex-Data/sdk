import fs from "fs";
import path from "path";

import { version } from "../../package.json";

fs.writeFileSync(
  path.join(__dirname, "..", "sdk", "version.ts"),
  `export const SDK_VERSION = "${version}";\n`,
);
