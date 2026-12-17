import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { packageManager, scripts } from "../../package.json";

const guard = new URL("../../scripts/check-bun-version.mjs", import.meta.url);
const expected = packageManager.replace(/^bun@/, "");

test("checks the pinned Bun version before building extension artifacts", () => {
  expect(
    scripts.build.startsWith("bun scripts/check-bun-version.mjs && "),
  ).toBe(true);
  const result = spawnSync(process.execPath, [guard.pathname], {
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
});

test("rejects a mismatched Bun version with an actionable diagnostic", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--eval",
      `Object.defineProperty(process.versions, "bun", {value: "0.0.0"}); await import(${JSON.stringify(guard.href)});`,
    ],
    { encoding: "utf8" },
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(`Extension builds require Bun ${expected}`);
  expect(result.stderr).toContain("found 0.0.0");
});
