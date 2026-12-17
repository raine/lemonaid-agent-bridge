import { readFile } from "node:fs/promises";

const { packageManager } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const expected = packageManager.replace(/^bun@/, "");
if (process.versions.bun !== expected) {
  throw new Error(
    `Extension builds require Bun ${expected} (package.json packageManager); found ${process.versions.bun || "no Bun runtime"}. Install the required version before building or regenerating artifacts.`,
  );
}
