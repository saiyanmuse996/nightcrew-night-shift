// Restore sample-service/ to its deliberately imperfect fixture state.
import { cpSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
rmSync(join(root, "sample-service"), { recursive: true, force: true });
cpSync(join(root, "fixtures/sample-service"), join(root, "sample-service"), { recursive: true });
console.log("sample-service reset from fixtures/");
