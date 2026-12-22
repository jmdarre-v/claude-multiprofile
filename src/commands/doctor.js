// `claude-multiprofile doctor` - diagnose the whole setup.
//
// `status` answers "is each profile's paperwork in order?" It walks the
// registry and checks that the files it references exist. `doctor` answers a
// different question: "is this MACHINE in a state where profiles will behave?"
//
// The difference matters because the nastiest failures live outside the
// registry entirely:
//
//   - Two `claude` binaries on PATH, and the one that wins isn't the one you
//     upgraded. Every profile silently runs the old version.
//   - A broken/partial npm install (a package dir with node_modules but no
//     package.json and no bin symlink) that de-registers the binary and lets
//     PATH fall through to an older copy.
//   - A profile whose directory collides with another tool's data.
//   - Cross-profile read protection (issue #4) that has drifted out of sync
//     because profiles were added or removed by an older version.
//
// doctor is read-only by default. `--fix` repairs the things that are safe to
// repair automatically (currently: deny-rule drift).

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { getRegistry, registryLocation, registryHealth } from "../registry.js";
import { detectDefaults } from "../detect.js";
import { resolveClaude } from "../claudebin.js";
import {
  getBundleId,
  getBundleName,
  setBundleName,
  STAGED_LAUNCHER_NAME,
  setBundleId,
  uniqueBundleId,
  launcherCodeConfigDir,
  launcherGhConfigDir,
  setUiElement,
  isUiElement,
  desktopAccountUuid,
  stripAssetCatalog,
  hasAssetCatalog,
  compileApp,
  launchTargetFor,
  launcherUsesHelper,
  launcherWaitsForHelper,
  launcherHue,
  copyClaudeIcon,
  findClaudeApp,
  refreshLauncher,
  LSREGISTER,
  DEFAULT_APPLET_BUNDLE_ID,
  DEFAULT_DESKTOP_CONFIG_FILE,
  desktopConfigFile,
} from "../desktop.js";
import {
  DEFAULT_CLAUDE_CONFIG_DIR,
  ghTokenOverride,
  profileShell,
  copiedTranscripts,
  pathsIntoOtherProfile,
  rebaseJsonFile,
  flippedClaudeMdExcludes,
  SETTINGS_REBASE_KEYS,
} from "../code.js";
import {
  clonePathFor,
  cloneState,
  cloneVersions,
  ensureColoredClone,
  repaintClone,
  hasCustomIcon,
  pendingColorPath,
  shownColor,
  applyColor,
  removeCustomIcon,
  COLORS,
  parseRunningCopies,
  runningCopies,
  cloneIsRunning,
  cloneLockHeld,
  tryCloneLock,
} from "../appclone.js";
import { parseDockPaths, dockPinnedPaths, repointDockTiles, DOCK_BACKUP } from "../dock.js";
import { resyncDenyRules, auditDenyRules, readProtectionEnabled } from "../permissions.js";
import { updateBlockState, blockUpdates, wantsUpdateBlock } from "../updates.js";
import { recordFixPass } from "../state.js";
import { takeSnapshot, finishSnapshot, fixTargets, undoLatest } from "../snapshot.js";
import {
  helperState,
  installHelper,
  recentLaunchLog,
  unfinishedRefresh,
  refreshLeftovers,
  HELPER_PATH,
  LAUNCH_LOG,
} from "../launchhelper.js";
import { agentState, installAgent, readUpdaterStatus, relativeTime } from "../updater.js";
import { detectShell, rcPathForShell, readManagedAliases } from "../shell.js";
import {
  HOME,
  header,
  ok,
  warn,
  err,
  info,
  step,
  pathStr,
  tildify,
  fileExists,
  command,
  dim,
  isMac,
  compareVersions,
} from "../util.js";

const PKG_NAME = "claude-multiprofile";

// Directories under $HOME that belong to other tools in the Claude ecosystem.
// A profile pointing at one of these is a data-loss risk on `remove`.
const FOREIGN_DIRS = {
  ".claude-mem": "claude-mem",
  ".claude-profiles": "claude-profiles",
  ".claude-multiprofile": "this tool's own config",
};

// Tally of problems so we can print an accurate summary at the end.
function makeTally() {
  return { problems: 0, warnings: 0 };
}

// ---- Check: the shared claude binary ---------------------------------------

function checkClaudeBinary(t) {
  step("Claude Code binary");

  const bin = resolveClaude();
  if (!bin.found) {
    err("No `claude` on PATH.");
    info("Claude Code profiles cannot launch. Install Claude Code, then re-run.");
    t.problems++;
    return;
  }

  ok(`Resolved: ${tildify(bin.winner)}`);
  info(`Version:  ${bin.version || "unknown"}`);

  if (bin.shadowed.length > 0) {
    // More than one copy is not automatically wrong (nvm users often have one
    // per Node version), but it IS the single most common cause of "I
    // upgraded and nothing changed", so we always surface it.
    warn(
      `${bin.shadowed.length} additional \`claude\` on PATH, shadowed by the one above:`
    );
    for (const p of bin.shadowed) console.log(`      ${dim(tildify(p))}`);
    info("If the winning version looks stale, the shadowed copy may be the one you upgraded.");
    t.warnings++;
  }
}

// ---- Check: broken/partial npm installs ------------------------------------
//
// The failure we actually hit: an npm package directory left with
// node_modules/ (and/or vendor/) but no package.json. npm no longer treats it
// as installed, the bin symlink disappears, and PATH quietly falls through to
// a different copy. Detect it by inspecting the global root.

function globalNodeModules() {
  try {
    return execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      timeout: 15_000,
    }).trim();
  } catch {
    return null;
  }
}

// Pull a version out of whatever a command prints for `--version`. Tools pad
// it differently ("2.1.126 (Claude Code)", "v1.2.3", a bare "0.1.19"), so we
// take the first dotted-numeric token and ignore the decoration. Returns null
// when there is nothing version-shaped, which is a normal outcome and not an
// error.
export function parseReportedVersion(output) {
  // No leading \b: there is no word boundary between the "v" and the "1" of
  // "v1.2.3" (both are word characters), so requiring one would skip the
  // start and match "2.3" out of the middle. The trailing guard stops the
  // match from ending mid-number.
  const m = String(output || "").match(/(\d+\.\d+(?:\.\d+)?)(?![\d.])/);
  return m ? m[1] : null;
}

// Resolve a package's `bin` field into { commandName: absolutePath }. npm
// allows either a bare string (one command, named after the package) or a map.
// Pure, so the shape handling is testable without a filesystem.
export function binTargetsFor(dir, pkg) {
  const bins =
    typeof pkg.bin === "string"
      ? { [pkg.name || path.basename(dir)]: pkg.bin }
      : pkg.bin && typeof pkg.bin === "object" && !Array.isArray(pkg.bin)
        ? pkg.bin
        : {};
  const out = {};
  for (const [name, rel] of Object.entries(bins)) {
    if (typeof rel === "string" && rel) out[name] = path.join(dir, rel);
  }
  return out;
}

// Validate what a package declares as its executable, rather than inferring
// health from directory structure.
//
// The failure this exists for: Claude Code 2.1.240 shipped with a postinstall
// that downloads a platform-native binary and then finishes wiring up
// `bin/claude.exe`. When that postinstall stops partway, you are left with a
// perfect package.json, a downloaded binary, and a `bin` entry that is still
// the 500-byte "not installed" stub at mode 644. Every structural check
// passes while `claude` cannot start at all. Checking the manifest and
// declaring victory is worse than saying nothing, because it actively points
// the user away from the real fault.
//
// Returns { problems, warnings } so the caller's one-line summary cannot
// contradict the detail printed above it. Saying "looks intact" directly under
// a warning is the same false reassurance this check exists to remove.
function checkBinTargets(dir, pkg, t) {
  let problems = 0;
  let warnings = 0;

  for (const [cmdName, target] of Object.entries(binTargetsFor(dir, pkg))) {
    const rel = path.relative(dir, target);
    if (!fileExists(target)) {
      err(`  "${cmdName}" points at ${rel}, which does not exist.`);
      problems++;
      t.problems++;
      continue;
    }

    // The executable bit is the difference between "runs" and the confusing
    // `permission denied` you get when a shell finds the file and cannot
    // exec it.
    try {
      fs.accessSync(target, fs.constants.X_OK);
    } catch {
      err(`  "${cmdName}" (${rel}) is not executable.`);
      info("    A shell that finds it will fail with `permission denied`.");
      problems++;
      t.problems++;
      suggestPostinstall(dir, pkg);
      continue;
    }

    // Executable is still not the same as working: a native binary can be
    // unsigned (macOS kills those outright on Apple Silicon), corrupt, or
    // missing a dependency. Running it is the only honest test.
    const probe = spawnSync(target, ["--version"], {
      encoding: "utf8",
      timeout: 20_000,
    });
    if (probe.error) {
      err(`  "${cmdName}" could not be executed: ${probe.error.message}`);
      problems++;
      t.problems++;
    } else if (probe.signal) {
      err(`  "${cmdName}" was killed by ${probe.signal} when run.`);
      if (probe.signal === "SIGKILL" && isMac()) {
        info("    On Apple Silicon this usually means the binary is unsigned");
        info("    or its signature is invalid, so the kernel refuses to start it.");
      }
      problems++;
      t.problems++;
      suggestPostinstall(dir, pkg);
    } else if (probe.status !== 0) {
      err(`  "${cmdName}" exited ${probe.status} when run.`);
      const out = `${probe.stdout || ""}${probe.stderr || ""}`.trim().split("\n")[0];
      if (out) info(`    It said: ${out}`);
      problems++;
      t.problems++;
      suggestPostinstall(dir, pkg);
    } else {
      // It runs. That still leaves one way to be wrong: the command can be a
      // different build than the package describing it, which happens when an
      // install step fetches an artifact that does not match the manifest.
      // Everything looks healthy and you are simply not running the version
      // you think, which is the whole "I upgraded and nothing changed" trap.
      const reported = parseReportedVersion(`${probe.stdout || ""}${probe.stderr || ""}`);
      if (reported && pkg.version && reported !== pkg.version) {
        warn(`  "${cmdName}" reports ${reported}, but the package says ${pkg.version}.`);
        info("    The installed command is not the build this package describes.");
        info(`    Reinstall to line them up: ${command(`npm install -g ${pkg.name || path.basename(dir)}@latest --force`)}`);
        warnings++;
        t.warnings++;
      }
    }
  }

  return { problems, warnings };
}

function suggestPostinstall(dir, pkg) {
  const post = pkg.scripts && pkg.scripts.postinstall;
  if (post) {
    // Re-running the package's own postinstall is the least destructive fix
    // and usually the exact step that did not finish.
    // NOTE: absolute path, not tildified. A quoted "~" does not expand in
    // zsh/bash, so cd "~/..." would fail.
    info(`    Re-run its install step: ${command(`cd "${dir}" && ${post}`)}`);
  }
  info(`    Or reinstall: ${command(`npm install -g ${pkg.name || path.basename(dir)}@latest --force`)}`);
}

function checkBrokenInstalls(t) {
  step("npm install integrity");

  const root = globalNodeModules();
  if (!root || !fileExists(root)) {
    info("Could not determine the global npm root; skipping this check.");
    return;
  }

  // Only inspect the packages we care about: Claude Code and this tool.
  const suspects = [
    path.join(root, "@anthropic-ai", "claude-code"),
    path.join(root, PKG_NAME),
  ];

  let found = false;
  for (const dir of suspects) {
    if (!fileExists(dir)) continue;
    found = true;
    const manifest = path.join(dir, "package.json");
    if (!fileExists(manifest)) {
      err(`Broken install: ${tildify(dir)}`);
      info("  The directory exists but has no package.json.");
      info("  npm won't treat it as installed and its command may vanish from PATH.");
      info(`  Fix: ${command(`npm install -g ${path.basename(dir)}@latest --force`)}`);
      t.problems++;
    } else {
      let pkg = null;
      try {
        pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
      } catch {
        warn(`${tildify(dir)}: package.json is unreadable or malformed.`);
        t.warnings++;
        continue;
      }
      const label = `${pkg.name || path.basename(dir)} ${pkg.version || ""}`.trim();
      // A present package.json is NOT proof the command works. Verify what the
      // package actually declares as its executable, because a half-finished
      // postinstall leaves the manifest perfect and the binary unusable.
      const bin = checkBinTargets(dir, pkg, t);
      if (bin.problems > 0) {
        warn(`${label}: package metadata is fine but its command is not usable.`);
      } else if (bin.warnings > 0) {
        warn(`${label} is installed, but see the note above.`);
      } else {
        ok(`${label} install looks intact.`);
      }
    }
  }

  if (!found) {
    info("Neither Claude Code nor this tool is installed in the global npm root.");
    info(dim("  (Normal if you installed via Homebrew, a version manager, or run via npx.)"));
  }
}

// ---- Check: this tool's own version ----------------------------------------

function checkOwnVersion(t, currentVersion) {
  step("claude-multiprofile version");
  info(`Installed: ${currentVersion}`);

  let latest = null;
  try {
    latest = execFileSync("npm", ["view", PKG_NAME, "version"], {
      encoding: "utf8",
      timeout: 20_000,
    }).trim();
  } catch {
    info("Could not reach the npm registry to check for updates (offline?).");
    return;
  }

  const cmp = compareVersions(currentVersion, latest);
  if (cmp < 0) {
    warn(`A newer version is available: ${latest}`);
    info(`Upgrade with ${command("claude-multiprofile upgrade")}`);
    t.warnings++;
  } else if (cmp > 0) {
    info(`Ahead of npm (${latest} published): running an unreleased build.`);
  } else {
    ok("Up to date.");
  }
}

// ---- Check: profile directories & collisions -------------------------------

function checkProfiles(t, reg) {
  step("Profiles");

  if (reg.profiles.length === 0) {
    info("No profiles configured.");
    return;
  }

  // Each profile's alias is looked up in the rc file it recorded, not the one
  // for $SHELL (#21): from a session whose $SHELL differs, every alias used to
  // read missing. Files are read once each.
  const aliasesIn = new Map();
  const aliasesAt = (p) => {
    const { shell, rcPath } = profileShell(p);
    if (!aliasesIn.has(rcPath)) aliasesIn.set(rcPath, new Set(readManagedAliases(shell, rcPath).map((a) => a.name)));
    return { names: aliasesIn.get(rcPath), rcPath };
  };

  // Detect two profiles pointing at the same directory, which is a genuine
  // conflict where each would clobber the other's state.
  const dirOwners = new Map();

  for (const p of reg.profiles) {
    console.log("");
    console.log(`  ${pathStr(p.name)} ${dim(`(${p.type})`)}`);

    const dirs = [];
    if (p.code && p.code.configDir) dirs.push(["Code config", p.code.configDir]);
    if (p.desktop && p.desktop.dataDir) dirs.push(["Desktop data", p.desktop.dataDir]);
    if (p.desktop && p.desktop.appPath) dirs.push(["Launcher", p.desktop.appPath]);

    for (const [label, dir] of dirs) {
      if (fileExists(dir)) {
        console.log(`    ✓ ${label}: ${tildify(dir)}`);
      } else {
        console.log(`    ✗ ${label}: ${tildify(dir)} ${dim("(missing)")}`);
        t.problems++;
      }

      // Foreign-directory collision: is this profile squatting on another
      // tool's data? Deleting the profile would take that tool's data with it.
      const base = path.basename(dir);
      if (FOREIGN_DIRS[base] && dir === path.join(HOME, base)) {
        err(`      Collision: this is ${FOREIGN_DIRS[base]}'s directory.`);
        info("      `remove` on this profile would offer to delete it. Consider renaming the profile.");
        t.problems++;
      }

      // Same-directory conflict between two profiles.
      if (label !== "Launcher") {
        const prev = dirOwners.get(dir);
        if (prev && prev !== p.name) {
          err(`      Conflict: also used by profile "${prev}".`);
          t.problems++;
        }
        dirOwners.set(dir, p.name);
      }
    }

    if (p.code && p.code.aliasName) {
      const { names, rcPath } = aliasesAt(p);
      if (names.has(p.code.aliasName)) {
        console.log(`    ✓ Alias "${p.code.aliasName}" present in ${tildify(rcPath)}`);
      } else {
        console.log(`    ✗ Alias "${p.code.aliasName}" missing from ${tildify(rcPath)}`);
        t.problems++;
      }
    }
  }
}

// ---- Check: launcher bundle IDs --------------------------------------------
//
// The v0.1.9 bug class: every osacompile'd launcher shares the default
// AppleScript bundle identifier, so LaunchServices treats all profile
// launchers as the same app and Dock double-clicks stop resolving. Profiles
// created before v0.1.9 still carry the default ID unless `repair` was run.
// This check finds them; --fix restamps and re-registers on the spot.
// refreshLauncher and LSREGISTER live in desktop.js, shared with `color`.

// ---- Check: launcher names ---------------------------------------------------
//
// Launchers created between v0.1.24 and v0.1.34 are named "staged", from the
// temporary folder they were compiled in (#14), and that is the name Raycast,
// Alfred and the app switcher show. Only that exact name is changed: a name
// the user gave a launcher is theirs.

function checkLauncherNames(t, reg, fix) {
  if (!isMac()) return;
  const stuck = reg.profiles.filter(
    (p) => p.desktop && p.desktop.appPath && fileExists(p.desktop.appPath) &&
      getBundleName(p.desktop.appPath) === STAGED_LAUNCHER_NAME
  );
  if (stuck.length === 0) return;

  step("Launcher names");
  for (const p of stuck) {
    const name = path.basename(p.desktop.appPath, ".app");
    warn(`${p.name}: its launcher shows as "${STAGED_LAUNCHER_NAME}" in Raycast, Alfred and the app switcher.`);
    if (fix) {
      if (setBundleName(p.desktop.appPath, name)) {
        refreshLauncher(p.desktop.appPath);
        ok(`  Repaired: renamed to "${name}".`);
      } else {
        err("  Could not rename it.");
        t.problems++;
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
    }
  }
}

function checkLauncherBundleIds(t, reg, fix) {
  if (!isMac()) return;
  const launchers = reg.profiles.filter(
    (p) => p.desktop && p.desktop.appPath && fileExists(p.desktop.appPath)
  );
  if (launchers.length === 0) return;

  step("Launcher bundle IDs");

  for (const p of launchers) {
    const id = getBundleId(p.desktop.appPath);
    if (id === null) {
      warn(`${p.name}: could not read the launcher's Info.plist.`);
      t.warnings++;
      continue;
    }
    if (id !== DEFAULT_APPLET_BUNDLE_ID) {
      ok(`${p.name}: ${dim(id)}`);
      // The stock asset catalog overrides the Claude icon we copy in, so the
      // Dock shows a blank or generic tile while Finder shows the right one.
      if (hasAssetCatalog(p.desktop.appPath)) {
        if (fix) {
          if (stripAssetCatalog(p.desktop.appPath)) {
            refreshLauncher(p.desktop.appPath);
            ok("  Repaired: launcher now uses the Claude icon in the Dock.");
          }
        } else {
          info(`${p.name}: its Dock icon is being overridden by the stock AppleScript icon.`);
          info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
          t.warnings++;
        }
      }
      // Launchers built before v0.1.22 still take their own Dock tile, which
      // is what leads people to pin the shared Claude.app by mistake.
      if (isUiElement(p.desktop.appPath) === true) {
        if (fix) {
          if (setUiElement(p.desktop.appPath, false)) {
            // Editing Info.plist without touching the bundle leaves Finder and
            // the Dock showing whatever icon they cached, which reads as a
            // blank tile. `repair` has always done this; --fix did not, and
            // that is what made a repaired launcher look broken.
            refreshLauncher(p.desktop.appPath);
            ok("  Repaired: launcher can stay pinned in the Dock again.");
          }
        } else {
          info(`${p.name}: its launcher is marked as a background agent, so macOS will not keep it pinned.`);
          info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
          t.warnings++;
        }
      }
      continue;
    }
    // Still on the colliding default.
    warn(`${p.name}: launcher still has the default AppleScript bundle ID.`);
    info("  With two or more launchers like this, Dock double-clicks can stop working.");
    if (fix) {
      const newId = uniqueBundleId(p.name);
      if (setBundleId(p.desktop.appPath, newId)) {
        try {
          execFileSync(LSREGISTER, ["-f", p.desktop.appPath], { stdio: "pipe" });
        } catch {
          // Restamping alone still fixes the collision on next registration.
        }
        ok(`  Repaired: restamped as ${newId} and re-registered.`);
      } else {
        err("  Could not rewrite the bundle ID.");
        t.problems++;
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")} or ${command(`claude-multiprofile repair ${p.name}`)}`);
      t.warnings++;
    }
  }
}

// ---- Check: launchers export CLAUDE_CONFIG_DIR ------------------------------
//
// v0.1.12 started passing `--env CLAUDE_CONFIG_DIR=...` in the launch line so
// Claude Code sessions spawned from inside Desktop stay in the profile instead
// of falling back to the shared ~/.claude. Launchers built before that keep
// their old line, and the symptom is invisible: Desktop is isolated, the
// launcher works, and only the CLI half quietly merges. This finds them.
//
// Only profiles with BOTH a Desktop launcher and a Code target need the flag.

function checkLauncherEnv(t, reg, fix) {
  if (!isMac()) return;
  const candidates = reg.profiles.filter(
    (p) =>
      p.desktop &&
      p.desktop.appPath &&
      fileExists(p.desktop.appPath) &&
      p.code &&
      p.code.configDir
  );
  // Desktop profiles with no Code target at all. Not a fault (Desktop-only is
  // a legitimate choice), but it surprises people: Claude Code opened from
  // inside such a profile uses the shared ~/.claude, so it is worth naming.
  // Informational only, so it stays out of the problem and warning tallies.
  const desktopOnly = reg.profiles.filter((p) => p.desktop && !p.code);

  if (candidates.length === 0 && desktopOnly.length === 0) return;

  step("Desktop-spawned Claude Code");

  for (const p of desktopOnly) {
    info(`${p.name}: Desktop only, so Claude Code opened inside it uses ${tildify(DEFAULT_CLAUDE_CONFIG_DIR)}.`);
    console.log(
      `      ${dim(`Give it its own with ${command("claude-multiprofile add")}, choosing Claude Code and the name "${p.name}".`)}`
    );
  }

  for (const p of candidates) {
    const current = launcherCodeConfigDir(p.desktop.appPath);
    const expected = p.code.configDir;

    if (current === undefined) {
      warn(`${p.name}: could not read the launcher's script.`);
      t.warnings++;
      continue;
    }
    if (current === expected) {
      ok(`${p.name}: launcher exports ${dim(tildify(expected))}`);
      continue;
    }

    if (current === null) {
      warn(`${p.name}: launcher does not set CLAUDE_CONFIG_DIR.`);
      info("  Claude Code started from inside this Desktop profile will use the");
      info(`  shared ${tildify(DEFAULT_CLAUDE_CONFIG_DIR)} instead of the profile's own config.`);
    } else {
      warn(`${p.name}: launcher exports a stale config dir.`);
      info(`  Launcher says: ${tildify(current)}`);
      info(`  Profile wants: ${tildify(expected)}`);
    }

    if (!fix) {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
      continue;
    }

    // Rebuilding replaces the bundle, so the icon and bundle ID have to be
    // reapplied and LaunchServices re-informed, same as `rename` does.
    if (!fileExists(p.desktop.claudeAppPath)) {
      err(`  Cannot rebuild: Claude.app not found at ${p.desktop.claudeAppPath}`);
      t.problems++;
      continue;
    }
    try {
      compileApp({
        name: p.name,
        dataDir: p.desktop.dataDir,
        appPath: p.desktop.appPath,
        ...launchTargetFor(p.name, p.desktop),
        codeConfigDir: expected,
        // Carry gh isolation through the rebuild; omitting it here would
        // strip a working GH_CONFIG_DIR while repairing the other variable.
        ghConfigDir: p.code.ghConfigDir || undefined,
      });
      copyClaudeIcon(p.desktop.appPath, p.desktop.claudeAppPath);
      refreshLauncher(p.desktop.appPath);
      ok(`  Repaired: launcher rebuilt and now exports ${tildify(expected)}`);
    } catch (e) {
      err(`  Could not rebuild the launcher: ${e.message}`);
      info(`  Recreate it with ${command("claude-multiprofile add")} using the same name and paths.`);
      t.problems++;
    }
  }
}

// ---- Check: two profiles signed in as the same account ----------------------
//
// The failure this exists for, reported 2026-09-18: after a Claude Desktop
// update, both the default install and a profile opened as the same account.
// Everything structural was correct. The launchers worked, the data
// directories were separate, LaunchServices resolved properly, and `doctor`
// reported no problems. What had actually happened is that a `claude://`
// sign-in deep link was routed to the wrong running instance, so the token
// landed in the wrong data directory.
//
// No path check can see this, because no path is wrong. The only visible
// signal is that two data directories record the same account, which is never
// legitimate: the entire point of a profile is to be a different account.
//
// Not auto-fixable. Undoing it means signing out and back in, with only one
// Claude running, which is the user's to do.

function checkAccountCollisions(t, reg) {
  const defaults = detectDefaults();
  const seats = [];
  if (defaults.desktop) {
    seats.push({ label: "default", dataDir: defaults.desktop.dataDir });
  }
  for (const p of reg.profiles) {
    if (p.desktop && p.desktop.dataDir) {
      seats.push({ label: p.name, dataDir: p.desktop.dataDir });
    }
  }
  if (seats.length < 2) return;

  step("Signed-in accounts");

  const byAccount = new Map();
  let anySignedIn = false;
  for (const s of seats) {
    const id = desktopAccountUuid(s.dataDir);
    if (!id) {
      info(`${s.label}: not signed in yet.`);
      continue;
    }
    anySignedIn = true;
    // Show a short prefix rather than the whole identifier: enough to compare
    // two entries by eye, without printing an account ID in full.
    info(`${s.label}: account ${dim(id.slice(0, 8))}`);
    if (!byAccount.has(id)) byAccount.set(id, []);
    byAccount.get(id).push(s.label);
  }
  if (!anySignedIn) return;

  const collisions = [...byAccount.values()].filter((names) => names.length > 1);
  if (collisions.length === 0) {
    ok("Every profile is a different account.");
    return;
  }

  for (const names of collisions) {
    console.log("");
    err(`${names.join(" and ")} are signed in as the SAME account.`);
    info("  These are supposed to be different accounts, so one of them holds a");
    info("  token that belongs to the other.");
    info("  This happens when a sign-in runs while two Claude windows are open:");
    info("  the claude:// callback goes to whichever instance answers first, and");
    info("  the token lands in the wrong data folder. A Claude update that forces");
    info("  re-authentication is the usual trigger.");
    info("  To fix, in the profile that shows the wrong account:");
    info("    1. Quit every Claude window (Cmd+Q), leaving none running.");
    info("    2. Open only that profile and sign out.");
    info("    3. Sign back in with the account it should be, still with nothing else open.");
    t.problems++;
  }
}

// ---- Check: per-profile Claude clones ---------------------------------------
//
// Every Desktop profile launches its own clone of Claude.app, coloured or not
// (#7). The clone is a real Claude, so its updater runs inside it (#9): the
// copy can end up behind its source (never launched, never updated), level
// with it, or ahead of it (updated itself). Only "behind" is worth
// rebuilding. Separately, any update discards a tint, so a coloured copy's
// colour is checked on its own.

// Colour plays no part here: an uncoloured profile's clone goes stale just
// the same.
export function clonesToVersionCheck(profiles, exists = fileExists) {
  return profiles.filter(
    (p) => p.desktop && p.desktop.claudeAppPath && exists(clonePathFor(p.name))
  );
}

// A colour change that stopped part-way leaves the launcher on the old colour,
// and the launcher is what paints the copy after the next Claude update. An
// icon the user pasted on the launcher is theirs: shownColor does not name it,
// and the repair below keeps it.
function checkLauncherColor(t, p, fix) {
  const { appPath, color } = p.desktop;
  if (!appPath || !fileExists(appPath)) return;
  const clone = clonePathFor(p.name);
  const hue = launcherHue(appPath);
  const wrongHue = hue !== undefined && hue !== (color ? String(COLORS[color]) : "");
  const shown = shownColor(appPath, clone);
  if (!wrongHue && (!shown || shown === (color || null))) return;

  warn(`${p.name}: set to ${color || "no colour"}, but its launcher still has another colour.`);
  if (!fix) {
    info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
    t.warnings++;
    return;
  }
  try {
    compileApp({
      name: p.name,
      dataDir: p.desktop.dataDir,
      appPath,
      ...launchTargetFor(p.name, p.desktop),
      codeConfigDir: p.code ? p.code.configDir : undefined,
      ghConfigDir: p.code ? p.code.ghConfigDir || undefined : undefined,
    });
    if (shown || !hasCustomIcon(appPath)) {
      if (color) applyColor(appPath, clone, color);
      else removeCustomIcon(appPath);
    }
    refreshLauncher(appPath);
    ok(`  Repaired: its launcher is now ${color || "the standard icon"}.`);
  } catch (e) {
    err(`  Could not change the launcher's colour: ${e.message}`);
    t.problems++;
  }
}


// A repair that found the copy locked by an update in progress. That is not
// a problem: the update is doing the job, and the next doctor run looks again.
function reportBusy(e) {
  if (!e || e.code !== "CLONE_BUSY") return false;
  info("  It is being updated right now, so it was left alone; run doctor again in a minute.");
  return true;
}

function checkAppClones(t, reg, fix) {
  if (!isMac()) return;
  // Every Desktop profile wants its own clone now, not just coloured ones:
  // it is what lets the launcher focus the profile's window instead of
  // opening another copy on every click.
  const desktop = reg.profiles.filter((p) => p.desktop && p.desktop.claudeAppPath);
  if (desktop.length === 0) return;

  step("Per-profile Claude copies");
  const agentNow = agentState({ reg });
  const backgroundUpdates = agentNow.installed && agentNow.loaded;

  // Profiles created before v0.1.23 have no clone at all, so their launcher
  // still targets the shared Claude.app and must use `open -n`.
  for (const p of desktop.filter((x) => !fileExists(clonePathFor(x.name)))) {
    warn(`${p.name}: has no dedicated copy of Claude.app.`);
    info("  Clicking its Dock icon opens another window every time instead of");
    info("  focusing the one already open.");
    if (!fix) {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
      continue;
    }
    try {
      ensureColoredClone({
        name: p.name,
        claudeAppPath: p.desktop.claudeAppPath,
        color: p.desktop.color || null,
      });
      // The launcher has to be rebuilt to point at the new copy and drop -n.
      compileApp({
        name: p.name,
        dataDir: p.desktop.dataDir,
        appPath: p.desktop.appPath,
        ...launchTargetFor(p.name, p.desktop),
        codeConfigDir: p.code ? p.code.configDir : undefined,
        ghConfigDir: p.code ? p.code.ghConfigDir || undefined : undefined,
      });
      copyClaudeIcon(p.desktop.appPath, p.desktop.claudeAppPath);
      refreshLauncher(p.desktop.appPath);
      ok(`  Repaired: ${p.name} now has its own copy, and its icon focuses instead of duplicating.`);
    } catch (e) {
      if (!reportBusy(e)) {
        err(`  Could not build the copy: ${e.message}`);
        t.problems++;
      }
    }
  }

  for (const p of clonesToVersionCheck(desktop)) {
    const clone = clonePathFor(p.name);
    // A launcher or the background updater is working on it. What doctor
    // would see now (a version, a colour, a folder beside it) is half-way,
    // not wrong, and a repair would have to wait for the lock anyway.
    if (cloneLockHeld(clone)) {
      info(`${p.name}: its copy is being updated right now; doctor checks it again next time.`);
      continue;
    }
    const v = cloneVersions(clone, p.desktop.claudeAppPath);
    const state = cloneState(clone, p.desktop.claudeAppPath);

    // First, as a copy that is behind is painted by its launcher on the next
    // click.
    checkLauncherColor(t, p, fix);

    // Behind its source: rebuilding is an upgrade, and re-tints on the way.
    if (state === "behind") {
      // With a launcher that goes through the launch helper, being behind is
      // the normal state between a Claude update and the next time the
      // profile is opened: the helper rebuilds the copy on that click. That
      // is information, not a warning. A warning that is routinely nothing
      // teaches people to skim past the ones that matter, and it made every
      // upgrade after a Claude update end in "1 warning" with nothing wrong.
      // Only a launcher that opens the copy directly leaves it stuck.
      const managed = launcherUsesHelper(p.desktop.appPath) === true && helperState() !== "missing";
      const open = cloneIsRunning(clone);

      if (fix && !open) {
        info(`${p.name}: copy is Claude ${v.clone}, but ${v.source} is installed.`);
        try {
          ensureColoredClone({
            name: p.name,
            claudeAppPath: p.desktop.claudeAppPath,
            color: p.desktop.color || null,
            force: true,
          });
          ok("  Repaired: copy rebuilt from the current Claude.app.");
        } catch (e) {
          if (!reportBusy(e)) {
            err(`  Could not rebuild the copy: ${e.message}`);
            t.problems++;
          }
        }
        continue;
      }

      if (managed && backgroundUpdates) {
        info(`${p.name}: will update from Claude ${v.clone} to ${v.source} in the background, or when you next open it.`);
        if (open) info("  It is open now, so that happens after you quit it.");
        continue;
      }
      if (managed) {
        info(`${p.name}: will update from Claude ${v.clone} to ${v.source} the next time you open it.`);
        if (open) info("  It is open now, so that happens after you quit it and open it again.");
        continue;
      }

      warn(`${p.name}: copy is Claude ${v.clone}, but ${v.source} is installed.`);
      info("  Nothing updates it on its own: its launcher opens the copy directly.");
      if (fix) {
        info("  It is open right now, so it was left alone; rebuilding an open app can crash it.");
      } else {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      }
      t.warnings++;
      continue;
    }

    // Ahead of its source means Claude's updater ran inside the copy. That is
    // a working, newer build: keep it. Rebuilding would be a downgrade.
    if (state === "ahead") {
      info(`${p.name}: copy is Claude ${v.clone}, newer than the installed ${v.source}.`);
      info("  Claude updated this copy itself. Keeping it; rebuilding from the");
      info("  installed app would be a downgrade.");
    }

    // `color` was run while the profile was open. Its launcher applies it.
    if (fileExists(pendingColorPath(clone))) {
      info(`${p.name}: will change to ${p.desktop.color || "the standard icon"} the next time you open it.`);
      if (cloneIsRunning(clone)) info("  It is open now, so quit it and open it again from its launcher.");
      continue;
    }

    // Some other colour than the one set: a change that did not take.
    const want = p.desktop.color || null;
    const shown = shownColor(clone);
    if (shown && shown !== want) {
      warn(`${p.name}: set to ${want || "no colour"}, but its copy of Claude is still ${shown}.`);
      if (!fix) {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
        t.warnings++;
        continue;
      }
      try {
        if (repaintClone(clone, want) === "open") {
          info("  It is open now. Its launcher changes the colour the next time you open it.");
          t.warnings++;
        } else {
          refreshLauncher(clone);
          ok(`  Repaired: now ${want || "the standard icon"}. The Dock shows it from the next launch.`);
        }
      } catch (e) {
        if (!reportBusy(e)) {
          err(`  Could not change the colour: ${e.message}`);
          t.problems++;
        }
      }
      continue;
    }

    // An uncoloured copy has no tint to lose, so the version was the check.
    if (!p.desktop.color) {
      ok(`${p.name}: Claude ${dim(v.clone || "")}`);
      continue;
    }

    // A matching version says nothing about the colour. An update swaps the
    // whole bundle directory, and the tint is Finder metadata on the old one.
    if (hasCustomIcon(clone)) {
      ok(`${p.name}: ${p.desktop.color}, Claude ${dim(v.clone || "")}`);
      continue;
    }

    warn(`${p.name}: its ${p.desktop.color} colour is gone.`);
    info("  A Claude update replaces the whole app, and the colour went with it.");
    if (fix) {
      try {
        // From the copy itself, not the source: it may be the newer build.
        if (repaintClone(clone, p.desktop.color) === "open") {
          info("  It is open now. Its launcher puts the colour back the next time you open it.");
          t.warnings++;
        } else {
          refreshLauncher(clone);
          ok(`  Repaired: ${p.desktop.color} re-applied. The Dock shows it from the next launch.`);
        }
      } catch (e) {
        if (!reportBusy(e)) {
          err(`  Could not re-apply the colour: ${e.message}`);
          t.problems++;
        }
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
    }
  }
}

// ---- Check: what an old seed left behind ------------------------------------
//
// Before v0.1.31, seeding a Code profile copied the whole of ~/.claude. Two
// things from that are worth knowing about in existing profiles:
//
//   - Conversation transcripts from the default account. Reported, never
//     removed: they are conversations, and whether to keep them is the user's
//     call. Informational, so a profile that keeps them still reads clean.
//   - Paths in plugin manifests and settings that still lead into ~/.claude,
//     so the profile loads those plugins and hooks from the default profile
//     and changes there reach it too. --fix points each one at the profile's
//     own copy, only where that copy exists.

function checkSeededProfiles(t, reg, fix) {
  const code = reg.profiles.filter(
    (p) => p.code && p.code.configDir && p.code.configDir !== DEFAULT_CLAUDE_CONFIG_DIR && fileExists(p.code.configDir)
  );
  if (code.length === 0 || !fileExists(DEFAULT_CLAUDE_CONFIG_DIR)) return;

  step("Copied from your default Claude Code setup");
  for (const p of code) {
    const dir = p.code.configDir;
    let clean = true;

    const copied = copiedTranscripts(dir, DEFAULT_CLAUDE_CONFIG_DIR);
    if (copied > 0) {
      clean = false;
      info(`${p.name}: ${copied} conversation${copied === 1 ? " was" : "s were"} copied here from your default profile when it was created.`);
      info("  Seeding stopped copying conversations in v0.1.31. These are left as they are;");
      info(`  to drop them, delete the matching transcripts under ${tildify(path.join(dir, "projects"))}.`);
    }

    // Plugin manifests are entirely install paths, so all of them count.
    // settings.json only under SETTINGS_REBASE_KEYS: its other keys can point
    // at the default profile on purpose (#10).
    const settingsFile = path.join(dir, "settings.json");
    const files = [
      { file: path.join(dir, "plugins", "installed_plugins.json"), keys: null },
      { file: path.join(dir, "plugins", "known_marketplaces.json"), keys: null },
      { file: settingsFile, keys: SETTINGS_REBASE_KEYS },
    ].filter((x) => fileExists(x.file));
    let rebasable = 0;
    let stuck = 0;
    for (const { file, keys } of files) {
      const r = pathsIntoOtherProfile(file, DEFAULT_CLAUDE_CONFIG_DIR, dir, { keys });
      rebasable += r.rebasable;
      stuck += r.stuck;
    }

    // Undo what v0.1.31 got wrong: claudeMdExcludes entries it turned from
    // the default profile's CLAUDE.md into this profile's own.
    const flipped = fileExists(settingsFile)
      ? flippedClaudeMdExcludes(settingsFile, dir, DEFAULT_CLAUDE_CONFIG_DIR)
      : [];
    if (flipped.length > 0) {
      clean = false;
      warn(`${p.name}: claudeMdExcludes excludes this profile's own instructions instead of your default profile's.`);
      info("  v0.1.31's --fix rewrote these entries, which reversed what they were for:");
      for (const c of flipped) info(`    ${tildify(c.from)}  should be  ${tildify(c.to)}`);
      if (fix) {
        flippedClaudeMdExcludes(settingsFile, dir, DEFAULT_CLAUDE_CONFIG_DIR, { apply: true });
        ok("  Repaired: pointed back at your default profile. Takes effect in new sessions.");
      } else {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
        t.warnings++;
      }
    }

    if (rebasable > 0) {
      clean = false;
      warn(`${p.name}: ${rebasable} plugin or hook path${rebasable === 1 ? " leads" : "s lead"} into your default profile's folder.`);
      info("  So it loads those from the default profile, and changes there reach it too.");
      if (fix) {
        for (const { file, keys } of files) rebaseJsonFile(file, DEFAULT_CLAUDE_CONFIG_DIR, dir, { keys });
        ok("  Repaired: pointed at this profile's own copies. Takes effect in new sessions.");
      } else {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
        t.warnings++;
      }
    }
    if (stuck > 0) {
      clean = false;
      info(`${p.name}: ${stuck} path${stuck === 1 ? "" : "s"} still load${stuck === 1 ? "s" : ""} from your default profile, because this profile has no copy of ${stuck === 1 ? "it" : "them"}.`);
      info("  Left alone, since pointing elsewhere would break them. Reinstalling that plugin here gives it its own copy.");
    }
    if (clean) ok(`${p.name}: nothing copied from the default profile.`);
  }
}

// ---- Check: Desktop MCP connectors -------------------------------------------
//
// Desktop reads connectors from <data dir>/claude_desktop_config.json. Copying
// them at creation is a snapshot, and the default profile keeps moving: add a
// connector there next month and the profiles created today will not have it.
// Profiles created before connectors could be copied have none at all.
//
// This only REPORTS the difference. It never copies, with or without --fix,
// for two reasons. A connector's config often carries its own credentials,
// which belong to the default account. And `upgrade` runs --fix on its own, so
// a copying --fix would push the default profile's connectors into every
// profile on every upgrade, including one the user deliberately removed from
// a work profile. Whether a profile should have a connector is the user's
// call; `claude-multiprofile extensions` copies the ones they pick.

function checkDesktopConnectors(t, reg) {
  const desktop = reg.profiles.filter(
    (p) => p.desktop && p.desktop.dataDir && fileExists(p.desktop.dataDir)
  );
  if (desktop.length === 0 || !fileExists(DEFAULT_DESKTOP_CONFIG_FILE)) return;

  let wanted = [];
  try {
    const s = JSON.parse(fs.readFileSync(DEFAULT_DESKTOP_CONFIG_FILE, "utf8")).mcpServers;
    wanted = s && typeof s === "object" && !Array.isArray(s) ? Object.keys(s) : [];
  } catch {
    // Default profile's own config is unreadable: not this check's business.
    return;
  }
  if (wanted.length === 0) return;

  step("Desktop MCP connectors");
  for (const p of desktop) {
    const file = desktopConfigFile(p.desktop.dataDir);
    let have = [];
    if (fileExists(file)) {
      try {
        const c = JSON.parse(fs.readFileSync(file, "utf8"));
        have =
          c && typeof c.mcpServers === "object" && c.mcpServers && !Array.isArray(c.mcpServers)
            ? Object.keys(c.mcpServers)
            : [];
      } catch {
        warn(`${p.name}: claude_desktop_config.json is not valid JSON, so it was left alone.`);
        info(`  Claude may not load this profile's connectors. Fix the JSON by hand: ${tildify(file)}`);
        t.warnings++;
        continue;
      }
    }

    const missing = wanted.filter((k) => !have.includes(k));
    if (missing.length === 0) {
      ok(`${p.name}: has every connector your default profile has (${have.length}).`);
      continue;
    }
    // Informational: a profile without some of the default's connectors is
    // often exactly what the user wants.
    info(
      `${p.name}: does not have ${missing.length} connector${missing.length === 1 ? "" : "s"} your default profile has (${missing.join(", ")}).`
    );
    info(`  If it should, copy the ones you want with ${command("claude-multiprofile extensions")}.`);
  }
}

// ---- Check: managed updates --------------------------------------------------
//
// Since v0.1.29 a profile's copy of Claude does not update itself. Its
// launcher refreshes it from /Applications/Claude.app on the first click after
// that updates (src/launchhelper.js), and the copy's own updater is blocked
// per profile (src/updates.js). A self-update relaunches the copy onto the
// default account and throws away its colour, so this is the difference
// between a profile that stays itself and one that quietly does not.

function checkManagedUpdates(t, reg, fix) {
  if (!isMac()) return;
  const withCopies = reg.profiles.filter(
    (p) => p.desktop && p.desktop.claudeAppPath && fileExists(clonePathFor(p.name))
  );
  if (withCopies.length === 0) return;

  step("Profile updates");

  // The helper every managed launcher calls.
  const hs = helperState();
  if (hs !== "current") {
    if (hs === "missing") {
      warn("The launch helper is not installed.");
      info("  Launchers still open Claude without it, but copies are not kept current");
      info("  and a profile open on the wrong account is not caught.");
    } else {
      warn("The launch helper is an older version than this release ships.");
      info("  It still works; the newer one is what this release's fixes rely on.");
    }
    if (fix) {
      try {
        installHelper();
        ok(`  Repaired: helper written to ${tildify(HELPER_PATH)}`);
      } catch (e) {
        err(`  Could not write the helper: ${e.message}`);
        t.problems++;
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
    }
  }

  // The optional background updater (#34): off is a choice, not a problem.
  // On but stale (a new release changed what it runs, or a profile now uses
  // another Claude.app) or not loaded is drift, which --fix reloads.
  const agent = agentState({ reg });
  if (!agent.installed) {
    info(`Background updater: off. Copies update when each profile is opened (${command("claude-multiprofile updater on")} updates closed ones too).`);
  } else if (!agent.loaded || !agent.current) {
    warn(agent.loaded
      ? "The background updater's settings are out of date."
      : "The background updater is installed but not running.");
    if (fix) {
      try {
        installAgent({ reg });
        ok("  Repaired: background updater reloaded with current settings.");
      } catch (e) {
        err(`  Could not reload the background updater: ${e.message}`);
        t.problems++;
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
    }
  } else {
    const s = readUpdaterStatus();
    ok(`Background updater: on${s && s.lastRun ? `, last checked ${relativeTime(s.lastRun)}` : ", not run yet"} (${command("claude-multiprofile updater")} for details).`);
  }

  for (const p of withCopies) {
    // Launchers built before v0.1.29 open the copy directly. Launchers built
    // before v0.1.34 start the helper in the background and quit, and on
    // macOS 27 that gets the helper force-quit part-way through an update
    // (#13). Both are rebuilt in place.
    const usesHelper = fileExists(p.desktop.appPath) ? launcherUsesHelper(p.desktop.appPath) : undefined;
    const waits = usesHelper ? launcherWaitsForHelper(p.desktop.appPath) : undefined;
    if (usesHelper === false || waits === false) {
      if (usesHelper === false) {
        warn(`${p.name}: its launcher opens the copy directly, without the helper.`);
      } else {
        warn(`${p.name}: its launcher starts the helper and quits without waiting for it.`);
        info("  On macOS 27 that cuts an update off part-way: nothing opens, and a");
        info("  half-made copy is left behind.");
      }
      if (fix) {
        try {
          compileApp({
            name: p.name,
            dataDir: p.desktop.dataDir,
            appPath: p.desktop.appPath,
            ...launchTargetFor(p.name, p.desktop),
            codeConfigDir: p.code ? p.code.configDir : undefined,
            ghConfigDir: p.code ? p.code.ghConfigDir || undefined : undefined,
          });
          refreshLauncher(p.desktop.appPath);
          ok("  Repaired: launcher rebuilt in place (a Dock pin keeps working).");
        } catch (e) {
          err(`  Could not rebuild the launcher: ${e.message}`);
          t.problems++;
        }
      } else {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
        t.warnings++;
      }
    }

    // An update a launcher started and never finished. The helper logs
    // before it starts, so a run that was killed part-way leaves that line
    // with nothing after it, and usually a folder beside the copy.
    const clonePath = clonePathFor(p.name);
    const leftovers = refreshLeftovers(clonePath);
    const unfinished = unfinishedRefresh(path.basename(p.desktop.appPath, ".app"));
    if ((leftovers.length > 0 || unfinished) && cloneLockHeld(clonePath)) {
      // Not cut off: still running. Its folders are its work in progress.
      info(`${p.name}: its copy is being updated right now.`);
    } else if (leftovers.length > 0 || unfinished) {
      warn(`${p.name}: an update of its copy was cut off part-way${unfinished ? ` (${unfinished.message.replace(/^updating the copy /, "")}, at ${new Date(unfinished.at).toLocaleString()})` : ""}.`);
      if (leftovers.length > 0) info(`  It left ${leftovers.map((x) => path.basename(x)).join(" and ")} behind.`);
      // Under the copy's lock, like the launcher's own clean-up: an update
      // that started since the check above is between its two moves, and
      // these are its folders. None waits: one that is running cleans up.
      const release = fix && !cloneIsRunning(clonePath) ? tryCloneLock(clonePath) : null;
      if (release) {
        try {
          if (!fileExists(clonePath) && fileExists(clonePath + ".previous")) {
            fs.renameSync(clonePath + ".previous", clonePath);
          }
          for (const x of refreshLeftovers(clonePath)) fs.rmSync(x, { recursive: true, force: true });
          ok("  Repaired: cleaned up. The copy updates the next time you open it, or now with doctor --fix.");
        } catch (e) {
          err(`  Could not clean up: ${e.message}`);
          t.problems++;
        } finally {
          release();
        }
      } else if (fix && !cloneIsRunning(clonePath)) {
        info("  An update of it started just now, and cleans this up itself.");
      } else if (fix) {
        info("  It is open now; its launcher cleans this up the next time you open it.");
      } else {
        info(`  Clean up with ${command("claude-multiprofile doctor --fix")}; its launcher also does on the next click.`);
        t.warnings++;
      }
    }

    const block = updateBlockState(p.desktop.dataDir);
    if (!wantsUpdateBlock(p)) {
      info(`${p.name}: updates itself, by choice (${command(`claude-multiprofile self-update ${p.name} off`)} to change).`);
      continue;
    }
    if (block.state === "blocked") {
      ok(`${p.name}: updates managed by its launcher.`);
      continue;
    }
    if (block.state === "foreign") {
      info(`${p.name}: has its own Claude configuration (likely third-party inference), left alone.`);
      info(block.blocked
        ? "  It already blocks updates, so the copy stays put and its launcher keeps it current."
        : "  The copy may update itself, which relaunches it on the default account.");
      continue;
    }
    warn(`${p.name}: its copy of Claude updates itself.`);
    info("  Every update relaunches it on your default account and removes its colour.");
    if (fix) {
      try {
        blockUpdates(p.desktop.dataDir);
        ok("  Repaired: updates now managed by its launcher.");
        info("  Takes effect the next time the profile starts.");
      } catch (e) {
        err(`  Could not set up managed updates: ${e.message}`);
        t.problems++;
      }
    } else {
      info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
      t.warnings++;
    }
  }

  // What the helper hit recently. It never blocks a launch, so a failure only
  // shows up here.
  const errors = recentLaunchLog({ levels: ["ERROR"] });
  if (errors.length > 0) {
    warn(`The launch helper hit ${errors.length} error(s) in the last 7 days:`);
    for (const e of errors.slice(-3)) console.log(`      ${dim(e.line)}`);
    info(`  Full log: ${tildify(LAUNCH_LOG)}`);
    t.warnings++;
  }
}

// ---- Check: how the Desktop app is actually being started -------------------
//
// Desktop isolation lives in the launch COMMAND, not in the app: the launcher
// runs `open -a <copy> --args --user-data-dir=<profile>`. The copy carries no
// profile of its own, so anything that starts it WITHOUT that argument falls
// back to the shared default profile and quietly opens whichever account is
// signed in there.
//
// That is easy to trigger by accident, because launching a profile puts the
// COPY's icon in the Dock, and "Keep in Dock" pins the copy rather than the
// launcher. Every later click then bypasses the launcher. Spotlight, a Login
// Item, and the app relaunching itself after an update do the same thing.
//
// Nothing about the window looks wrong when this happens - it is simply the
// wrong account - so check the failure itself (a copy running with no
// --user-data-dir) and its usual cause (a copy pinned to the Dock).

// parseRunningCopies and runningCopies now live in src/appclone.js, next to the
// copies they describe, so rename and the rebuild paths can ask the same
// question. Re-exported here for existing callers and tests.
export { parseRunningCopies };

// Same for parseDockPaths, which moved to src/dock.js.
export { parseDockPaths };

function checkDesktopLaunchPath(t, reg, fix) {
  if (!isMac()) return;
  const withCopies = reg.profiles.filter(
    (p) => p.desktop && p.desktop.appPath && fileExists(clonePathFor(p.name))
  );
  if (withCopies.length === 0) return;

  step("Desktop launch path");

  const pinned = dockPinnedPaths();
  const repoint = [];
  let flagged = false;

  for (const p of withCopies) {
    const copyPath = clonePathFor(p.name);

    for (const proc of runningCopies(copyPath)) {
      if (proc.command.includes("--user-data-dir=")) continue;
      flagged = true;
      err(`${p.name}: running without --user-data-dir (pid ${proc.pid}).`);
      info(`  It is on the shared default profile, not ${pathStr(tildify(p.desktop.dataDir))},`);
      info("  so it shows whichever account that one is signed in to.");
      if (wantsUpdateBlock(p)) {
        info("  Its update block does not apply there either, so it can update itself");
        info("  and lose its colour.");
      }
      info(`  Open ${pathStr(tildify(p.desktop.appPath))}: it offers to quit this window`);
      info("  and reopen the profile.");
      t.problems++;
    }

    if (pinned && pinned.includes(copyPath.replace(/\/+$/, ""))) {
      flagged = true;
      warn(`${p.name}: its Claude copy is pinned to the Dock instead of its launcher.`);
      info("  Clicking that tile starts the copy directly, skipping the launcher,");
      info("  which is what drops --user-data-dir and opens the default profile.");
      if (fix && fileExists(p.desktop.appPath)) {
        repoint.push({ copy: copyPath, launcher: p.desktop.appPath });
      } else {
        info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
        t.warnings++;
      }
    }
  }

  // All at once, so the backup holds the Dock from before any of them changed.
  if (repoint.length > 0) {
    const names = repoint.map((r) => pathStr(tildify(r.launcher))).join(", ");
    try {
      repointDockTiles(repoint);
      ok(`Repaired: the Dock now opens ${names}.`);
      info(`  The Dock as it was is saved in ${tildify(DOCK_BACKUP)}`);
    } catch (e) {
      err(`Could not change the Dock: ${e.message}`);
      info(`  Remove the tile and pin this instead: ${names}`);
      t.problems++;
    }
  }

  if (pinned === null) {
    info("Could not read the Dock configuration; skipped the pinned-tile check.");
  } else {
    const stock = findClaudeApp();
    if (stock && pinned.includes(stock)) {
      info(`${tildify(stock)} is pinned to the Dock.`);
      info("  That is the unprofiled Claude: it always opens the shared default");
      info("  profile, never one of the profiles above.");
    }
  }

  if (!flagged) ok("Every running Claude copy was started through its launcher.");
}

// ---- Check: per-profile GitHub CLI isolation --------------------------------
//
// Two things can silently defeat it:
//
//   1. GH_TOKEN / GITHUB_TOKEN exported globally. gh prefers those over
//      anything in a config dir, so every profile would act as that token's
//      account no matter what the alias sets.
//   2. The gh config dir having gone missing (profile moved by hand, folder
//      deleted), which sends gh back to its default config.

function checkGhIsolation(t, reg, fix) {
  const isolated = reg.profiles.filter((p) => p.code && p.code.ghConfigDir);
  if (isolated.length === 0) return;

  step("GitHub CLI isolation");

  const override = ghTokenOverride();
  if (override) {
    warn(`${override} is set in your environment.`);
    info("  gh prefers that token over any config directory, so every profile");
    info("  acts as its account regardless of per-profile settings.");
    info("  Unset it in your shell config for per-profile gh logins to work.");
    t.warnings++;
  }

  for (const p of isolated) {
    if (fileExists(p.code.ghConfigDir)) {
      ok(`${p.name}: ${dim(tildify(p.code.ghConfigDir))}`);
      // The alias covers the terminal; the launcher covers Claude Code opened
      // from inside Desktop. Both have to export it or isolation is partial.
      if (isMac() && p.desktop && p.desktop.appPath && fileExists(p.desktop.appPath)) {
        const inLauncher = launcherGhConfigDir(p.desktop.appPath);
        if (inLauncher === null) {
          warn(`  Its Desktop launcher does not export GH_CONFIG_DIR.`);
          info("  Claude Code opened from the Desktop app would use your default gh account.");
          if (fix && fileExists(p.desktop.claudeAppPath)) {
            try {
              compileApp({
                name: p.name,
                dataDir: p.desktop.dataDir,
                appPath: p.desktop.appPath,
                ...launchTargetFor(p.name, p.desktop),
                codeConfigDir: p.code.configDir,
                ghConfigDir: p.code.ghConfigDir,
              });
              copyClaudeIcon(p.desktop.appPath, p.desktop.claudeAppPath);
              try {
                execFileSync(LSREGISTER, ["-f", p.desktop.appPath], { stdio: "pipe" });
              } catch {
                // Non-fatal.
              }
              ok("  Repaired: launcher rebuilt with both config dirs.");
            } catch (e) {
              err(`  Could not rebuild the launcher: ${e.message}`);
              t.problems++;
            }
          } else {
            info(`  Repair with ${command("claude-multiprofile doctor --fix")}`);
            t.warnings++;
          }
        }
      }
    } else {
      warn(`${p.name}: gh config folder is missing (${tildify(p.code.ghConfigDir)}).`);
      info("  gh will fall back to your default login for this profile.");
      // NOTE: mkdir arg uses the absolute path, not tildified. A quoted "~"
      // does not expand in zsh/bash. The warn line above keeps ~/ for display.
      info(`  Recreate it with ${command(`mkdir -p "${p.code.ghConfigDir}"`)} then sign in with ${command("gh auth login")}.`);
      t.warnings++;
    }
  }
}

// ---- Check: cross-profile read protection (issue #4) -----------------------

function checkDenyRules(t, reg, fix) {
  step("Cross-profile read protection");

  if (!readProtectionEnabled(reg)) {
    info(`Off: ${dim('"readProtection": false')} in ${tildify(registryLocation())}.`);
    if (fix) resyncDenyRules(reg, { verbose: true });
    return;
  }

  const findings = auditDenyRules(reg);
  if (findings.length === 0) {
    info("Not applicable (needs two or more profiles, at least one of them Code).");
    return;
  }

  const drifted = findings.filter((f) => f.missing.length > 0);
  if (drifted.length === 0) {
    ok("Every Code profile blocks reads of the others' directories.");
    return;
  }

  for (const f of drifted) {
    warn(`${f.name}: ${f.missing.length} of ${f.expected} deny rule(s) missing.`);
    console.log(`      ${dim(tildify(f.settingsPath))}`);
    if (f.symlink) {
      // --fix can't help here: writing is exactly what we refuse to do.
      info("      Its settings.json is a symlink out of the profile, so rules are not written.");
      if (f.target) info(`      It points at ${tildify(f.target)}`);
      info("      Replace the link with a real file to get read protection for this profile.");
    } else if (f.malformed) {
      info("      Its settings.json is not valid JSON, so it was left untouched.");
    }
  }

  // A symlinked or malformed settings.json is not repairable by rewriting it.
  const repairable = drifted.filter((f) => !f.symlink && !f.malformed);
  if (fix && repairable.length === 0) {
    warn("Nothing here is safe to repair automatically. See the notes above.");
    t.warnings++;
  } else if (fix) {
    resyncDenyRules(reg, { verbose: false });
    ok("Repaired: deny rules rewritten from the registry.");
  } else {
    info(`Repair with ${command("claude-multiprofile doctor --fix")}`);
    t.warnings++;
  }
}

// ---- Top-level -------------------------------------------------------------

// `doctor --undo`: put back what the most recent `doctor --fix` changed.
function undoLastFix(args) {
  const r = undoLatest({ force: args.includes("--force") });
  if (!r) {
    info("Nothing to undo: no doctor --fix run has a snapshot.");
    return;
  }
  step(`Undoing the doctor --fix run from ${new Date(r.at).toLocaleString()}`);
  for (const f of r.restored) ok(`Restored ${tildify(f)}`);
  for (const f of r.removed) ok(`Removed ${tildify(f)} (that run created it)`);
  for (const s of r.skipped) warn(`Left ${tildify(s.path)} alone: ${s.why}.`);
  if (r.skipped.length > 0) {
    info(`  Use ${command("claude-multiprofile doctor --undo --force")} to put those back anyway.`);
  }
  // A launcher whose script or plist came back needs macOS to re-read it.
  const launchers = new Set();
  for (const f of r.restored) {
    const m = f.match(/^(.*?\.app)\/Contents\//);
    if (m) launchers.add(m[1]);
  }
  for (const a of launchers) refreshLauncher(a);
  console.log("");
  info("Not part of an undo: rebuilt copies of Claude.app, re-applied colours, and a launcher's");
  info("removed icon catalog. Those are rebuilt rather than edited, and doctor --fix redoes them.");
  if (fileExists(DOCK_BACKUP)) {
    info("Nor is a changed Dock tile. To put the whole Dock back as it was before that change:");
    info(`  ${command(`defaults import com.apple.dock "${DOCK_BACKUP}" && killall Dock`)}`);
  }
}

export async function doctor(args = []) {
  header("claude-multiprofile doctor");

  if (args.includes("--undo")) return undoLastFix(args);

  const fix = args.includes("--fix");
  const t = makeTally();
  const reg = getRegistry();

  // Before any check can change anything: record what --fix may touch.
  let snap = null;
  if (fix) {
    try {
      snap = takeSnapshot(fixTargets(reg));
    } catch (e) {
      warn(`Could not take a snapshot before fixing (${e.message}); this run cannot be undone.`);
    }
  }

  // Version of this tool, read the same way cli.js does.
  let currentVersion = "unknown";
  try {
    const pkgPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "..",
      "..",
      "package.json"
    );
    currentVersion = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
  } catch {
    // Non-fatal; the version check will just report "unknown".
  }

  // A corrupt registry first: every later check reads from it, and a corrupt
  // file otherwise masquerades as "no profiles configured".
  if (registryHealth().state === "corrupt") {
    step("Registry");
    err(`${tildify(registryLocation())} exists but is not valid JSON.`);
    info("Profiles are configured but can't be read. Mutating commands will refuse to run.");
    info(`Fix the JSON by hand; a last-known-good copy may exist at ${tildify(registryLocation())}.bak`);
    t.problems++;
  }

  checkClaudeBinary(t);
  checkBrokenInstalls(t);
  checkOwnVersion(t, currentVersion);
  checkProfiles(t, reg);
  checkLauncherBundleIds(t, reg, fix);
  checkLauncherNames(t, reg, fix);
  checkLauncherEnv(t, reg, fix);
  checkAccountCollisions(t, reg);
  checkAppClones(t, reg, fix);
  checkManagedUpdates(t, reg, fix);
  checkDesktopLaunchPath(t, reg, fix);
  checkGhIsolation(t, reg, fix);
  checkSeededProfiles(t, reg, fix);
  checkDesktopConnectors(t, reg);
  checkDenyRules(t, reg, fix);

  // ---- Summary -------------------------------------------------------------

  console.log("");
  const defaults = detectDefaults();
  info(`Registry: ${pathStr(tildify(registryLocation()))}`);
  info(
    `Default Claude: Desktop ${defaults.desktop ? "detected" : "not detected"}, Code ${
      defaults.code ? "detected" : "not detected"
    }`
  );

  // A completed fix pass is what brings profiles up to this version's way of
  // working. Record it, so later commands stop reminding. Problems it could
  // not fix are still reported above and by the next doctor run.
  if (fix) recordFixPass(currentVersion === "unknown" ? null : currentVersion);

  if (snap) {
    let changed = [];
    try {
      changed = finishSnapshot(snap);
    } catch {
      // The fixes stand; only the undo record is lost.
    }
    // state.json alone is bookkeeping, not a change worth undoing.
    const real = changed.filter((f) => !f.endsWith(`${path.sep}state.json`));
    if (real.length === 0 && changed.length > 0) fs.rmSync(snap.dir, { recursive: true, force: true });
    if (real.length > 0) {
      console.log("");
      info(`--fix changed ${real.length} file${real.length === 1 ? "" : "s"}. To put ${real.length === 1 ? "it" : "them"} back: ${command("claude-multiprofile doctor --undo")}`);
    }
  }

  console.log("");
  if (t.problems === 0 && t.warnings === 0) {
    ok("No problems found.");
  } else {
    if (t.problems > 0) err(`${t.problems} problem${t.problems === 1 ? "" : "s"} found.`);
    if (t.warnings > 0) warn(`${t.warnings} warning${t.warnings === 1 ? "" : "s"}.`);
  }
}
