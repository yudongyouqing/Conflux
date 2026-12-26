import { readFileSync } from "node:fs";
import { join } from "node:path";

export const APP_VERSION = (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string }).version;
