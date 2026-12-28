import fs from "node:fs";
import path from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { confirm } from "@inquirer/prompts";
import { findProfile, replaceProfile } from "../registry.js";
import { cloneIsRunning, clonePathFor, psSnapshot } from "../appclone.js";
import { dataDirInUse, getBundleId, refreshLauncher } from "../desktop.js";
import { repointDockTiles } from "../dock.js";
import { updateBlockState } from "../updates.js";
import { buildApp } from "../standalone/build.js";
import { HOME, info, ok, requireMac, standalonePath, warn } from "../util.js";

function profileDirs(p) {
  const dirs = { dataDir: p.desktop.dataDir, configDir: p.code?.configDir, ghConfigDir: p.code?.ghConfigDir };
  const defaults = [path.join(HOME, "Library/Application Support/Claude"), path.join(HOME, ".claude")];
  for (const dir of [dirs.dataDir, dirs.configDir, ...(dirs.ghConfigDir ? [dirs.ghConfigDir] : [])]) {
    if (!dir || !path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error("Use a profile with existing Desktop and Code directories.");
    }
    const real = fs.realpathSync(dir);
    if (defaults.some(d => fs.existsSync(d) && fs.realpathSync(d) === real)) {
      throw new Error("Refusing to use a default profile directory.");
    }
  }
  if (p.desktop.selfUpdate || !updateBlockState(dirs.dataDir).blocked) {
    throw new Error("First run claude-multiprofile self-update " + p.name + " off");
  }
  return dirs;
}

export async function singleIcon(args) {
  requireMac("Single-icon mode");
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    restore: { type: "boolean" }, identity: { type: "string" },
    yes: { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  if (positionals.length !== 1 || (values.restore && values.identity !== undefined)) {
    throw new Error("Usage: single-icon <name> [--identity <name> | --restore] [--dry-run] [--yes]");
  }
  const [name] = positionals;
  const app = standalonePath(name);
  const p = findProfile(name);
  if (!p?.desktop?.appPath) throw new Error("Expected an existing Desktop profile.");
  const desktop = { ...p.desktop };
  const launcher = desktop.appPath;
  const copy = clonePathFor(name);
  const id = "com.claude-multiprofile.standalone." + name;
  const restore = values.restore;
  const identity = values.identity ?? desktop.singleIcon?.identity ?? "-";
  if (!identity.trim()) throw new Error("Missing signing identity.");
  if (restore && (!desktop.singleIcon || !fs.existsSync(launcher))) throw new Error("No launcher to restore.");
  const dirs = restore ? null : profileDirs(p);

  function checkIdle() {
    const ps = psSnapshot();
    if (!ps || cloneIsRunning(app, ps) || cloneIsRunning(copy, ps) || dataDirInUse(desktop.dataDir, ps)) {
      throw new Error("Quit this profile before changing its app.");
    }
    if (!isDeepStrictEqual(p, findProfile(name))) throw new Error("Profile changed. Try again.");
    const stat = fs.lstatSync(app, { throwIfNoEntry: false });
    if (stat && (!p.desktop.singleIcon || !stat.isDirectory() || getBundleId(app) !== id)) {
      throw new Error("Refusing to replace an unrecognized app at " + app);
    }
  }

  checkIdle();
  info(restore ? "Restore " + launcher : "Build and locally sign " + app + " using " + identity);
  info("Existing profile pins will move to the selected app. This may restart the Dock.");
  if (!restore) warn("Local signing may reset permissions. Rebuild after Claude updates.");
  if (values["dry-run"]) return;
  if (!values.yes && !(await confirm({ message: "Continue?", default: false }))) return;

  if (restore) {
    checkIdle();
    repointDockTiles([{ copy: app, launcher }, { copy, launcher }]);
    delete desktop.singleIcon;
    replaceProfile(name, { ...p, desktop });
    fs.rmSync(app, { recursive: true, force: true });
    ok("Restored " + launcher);
    return;
  }

  const parent = path.dirname(app);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(parent, ".build-"));
  const stage = path.join(temp, path.basename(app));
  const previous = path.join(temp, "previous");
  let committed = false;
  try {
    buildApp(stage, desktop.claudeAppPath, id, dirs, desktop.color, identity);
    if (getBundleId(stage) !== id) throw new Error("Unexpected profile identifier.");
    checkIdle();
    // A Dock bookmark follows the bundle directory. Keep its inode and
    // custom Finder icon on rebuild, replacing only the signed Contents.
    const rebuild = fs.existsSync(app);
    const target = rebuild ? path.join(app, "Contents") : app;
    const incoming = rebuild ? path.join(stage, "Contents") : stage;
    if (rebuild) fs.renameSync(target, previous);
    try {
      fs.renameSync(incoming, target);
      desktop.singleIcon = { identity };
      replaceProfile(name, { ...p, desktop });
      committed = true;
    } catch (error) {
      if (!fs.existsSync(incoming)) fs.renameSync(target, incoming);
      if (fs.existsSync(previous)) fs.renameSync(previous, target);
      throw error;
    }
  } finally {
    if (committed || !fs.existsSync(previous)) {
      fs.rmSync(temp, { recursive: true, force: true });
    } else warn("Previous app saved in " + previous);
  }
  refreshLauncher(app);
  ok("Open or pin " + app);
  repointDockTiles([{ copy: launcher, launcher: app }, { copy, launcher: app }]);
}
