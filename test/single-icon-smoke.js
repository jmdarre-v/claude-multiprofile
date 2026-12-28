// macOS integration test. Run with node test/single-icon-smoke.js.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-smoke-"));
process.env.HOME = tmp;
process.env.XDG_CONFIG_HOME = path.join(tmp, "config");
const { singleIcon } = await import("../src/commands/single-icon.js");
const { addToRegistry, findProfile, registryLocation } = await import("../src/registry.js");
const { desktopApp, standalonePath } = await import("../src/util.js");
const { blockUpdates } = await import("../src/updates.js");
const { getBundleId } = await import("../src/desktop.js");
const name = "cmp-smoke";
assert(registryLocation().startsWith(tmp + "/"));
assert(standalonePath(name).startsWith(tmp + "/"));
const p = {
  name, type: "both",
  desktop: { dataDir: tmp + "/Data", appPath: tmp + "/Test Launcher.app",
    claudeAppPath: "/Applications/Claude.app", color: "blue" },
  code: { configDir: tmp + "/Code", ghConfigDir: tmp + "/GitHub" },
};
try {
  for (const dir of [p.desktop.dataDir, p.desktop.appPath, p.code.configDir, p.code.ghConfigDir]) {
    fs.mkdirSync(dir);
  }
  addToRegistry(p);
  await assert.rejects(singleIcon([name, "--yes"]), /self-update/);
  blockUpdates(p.desktop.dataDir);
  await singleIcon([name, "--dry-run"]);
  assert.deepEqual(findProfile(name), p);
  await singleIcon([name, "--yes"]);
  const app = desktopApp(findProfile(name));
  assert.equal(getBundleId(app), "com.claude-multiprofile.standalone.cmp-smoke");
  const inode = fs.statSync(app).ino;
  await singleIcon([name, "--yes"]);
  assert.equal(fs.statSync(app).ino, inode);
  await singleIcon([name, "--restore", "--yes"]);
  assert.deepEqual(findProfile(name), p);
  assert(!fs.existsSync(app));
  console.log("Single-icon smoke test passed.");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
