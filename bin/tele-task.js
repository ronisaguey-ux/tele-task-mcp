#!/usr/bin/env node
"use strict";
// Stable entry point, same pattern as the other condoms: exec the built file from
// wherever this checkout lives, never a global npm link that a version bump renames.
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const built = join(__dirname, "..", "dist", "tele-task.js");
if (!existsSync(built)) {
  process.stderr.write("tele-task: dist/tele-task.js missing - run npm run build in " + join(__dirname, "..") + "\n");
  process.exit(3);
}
const result = spawnSync(process.execPath, [built, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status === null ? 1 : result.status);
