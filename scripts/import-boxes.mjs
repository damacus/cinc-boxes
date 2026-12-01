import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "./import-boxes.mts";

export { importVariant, publishRelease, verifyVariant } from "./import-boxes.mts";

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) run();
