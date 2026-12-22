// Per-profile Claude.app clones, so each profile's Dock tile can carry its
// own colour (GitHub issue #2).
//
// Why a clone is necessary:
//
// Our launcher is an AppleScript bundle that runs `open -n -a Claude.app` and
// then exits. The window you end up with belongs to Claude.app's process, not
// to the launcher, so the Dock tile is Claude's and customising the launcher's
// icon cannot touch it. Finder and Get Info show the custom icon (they look at
// our bundle); the running window does not. That is the whole of issue #2.
//
// The fix is to launch a per-profile COPY of Claude.app that carries the
// colour itself. Then the running process IS the thing we customised.
//
// Why this is cheap, and why it stays safe:
//
//   - `cp -Rc` makes an APFS copy-on-write clone. Measured on macOS 26.6:
//     about 0.6s and zero additional disk for an 800MB app, because the
//     blocks are shared until one side diverges.
//   - The icon is attached as Finder metadata (an `Icon\r` file plus the
//     custom-icon flag) rather than by editing anything inside the bundle.
//     Anthropic's signature and identity survive: the bundle still reports
//     com.anthropic.claudefordesktop with its original Team ID, and Gatekeeper
//     still accepts it. Keychain access keys on identity, so logins keep
//     working.
//   - Being honest about the cost: `codesign --verify --deep --strict` does
//     fail on a bundle with a custom icon ("resource fork, Finder information,
//     or similar detritus not allowed"). Plain verification and Gatekeeper
//     both pass. This is the same trade every custom-icon app makes.
//
// Everything here runs through `osascript -l JavaScript`, which has an
// Objective-C bridge and ships with macOS. No compiler, no Xcode Command Line
// Tools, no new npm dependency.
//
// The copy updates itself (issue #9):
//
// A clone is a real Claude.app, so Claude's own updater (Squirrel's ShipIt)
// runs inside it. It downloads the new build and swaps the whole bundle
// directory, then relaunches the copy directly. Three consequences, each
// handled here or in doctor:
//
//   - The copy can be NEWER than /Applications/Claude.app. That is not
//     staleness. Rebuilding from the source would be a downgrade, of a
//     profile whose data a newer build has already opened. So versions are
//     compared numerically, and only a copy that is behind gets rebuilt.
//   - The tint is Finder metadata on the old bundle directory, so it goes out
//     with it. Checking the version says nothing about whether the colour is
//     still there; hasCustomIcon does.
//   - The relaunch has no --user-data-dir, so the relaunched window runs on
//     the shared default profile. doctor's launch-path check reports it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { HOME, fileExists, tildify, compareVersions } from "./util.js";

// Where per-profile clones live. Outside ~/Applications so they do not clutter
// the app list the user browses; the launcher is the thing meant to be visible.
export const CLONE_PARENT = path.join(
  HOME,
  "Library",
  "Application Support",
  "claude-multiprofile",
  "apps"
);

// Hue rotations, in degrees, applied to Claude's own icon. Chosen to be
// distinguishable from each other and from the untinted original at Dock size.
export const COLORS = {
  orange: 25,
  red: 330,
  yellow: 55,
  green: 110,
  teal: 160,
  blue: 210,
  purple: 265,
  pink: 300,
};

export function isColor(name) {
  return Object.prototype.hasOwnProperty.call(COLORS, name);
}

export function clonePathFor(profileName) {
  return path.join(CLONE_PARENT, `Claude ${profileName}.app`);
}

// ---- The JXA bridge --------------------------------------------------------

function runJxa(script, args) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-jxa-"));
  const file = path.join(tmp, "s.js");
  fs.writeFileSync(file, script, "utf8");
  try {
    return execFileSync("/usr/bin/osascript", ["-l", "JavaScript", file, ...args], {
      encoding: "utf8",
      timeout: 60_000,
    }).trim();
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // Best effort; the OS clears its tmpdir.
    }
  }
}

const TINT_JS = `
ObjC.import('AppKit');
ObjC.import('CoreImage');
function run(argv) {
  var src = argv[0], dst = argv[1], deg = parseFloat(argv[2]);
  var data = $.NSData.dataWithContentsOfFile($(src));
  if (!data.js) return 'ERR no-data';
  var ci = $.CIImage.imageWithData(data);
  if (!ci.js) return 'ERR not-an-image';
  var f = $.CIFilter.filterWithName($('CIHueAdjust'));
  f.setDefaults;
  f.setValueForKey(ci, $('inputImage'));
  f.setValueForKey($.NSNumber.numberWithDouble(deg * Math.PI / 180), $('inputAngle'));
  var out = f.valueForKey($('outputImage'));
  var rep = $.NSCIImageRep.imageRepWithCIImage(out);
  var img = $.NSImage.alloc.initWithSize(rep.size);
  img.addRepresentation(rep);
  var bmp = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  var png = bmp.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  png.writeToFileAtomically($(dst), true);
  return 'OK';
}`;

const SETICON_JS = `
ObjC.import('AppKit');
function run(argv) {
  var img = $.NSImage.alloc.initWithContentsOfFile($(argv[0]));
  if (!img.js) return 'ERR could-not-load';
  return $.NSWorkspace.sharedWorkspace.setIconForFileOptions(img, $(argv[1]), 0) ? 'OK' : 'ERR set-failed';
}`;

// A nil image removes the custom icon: the Icon\r file and the FinderInfo
// flag both go. It has to be $() (nil); JavaScript null arrives as NSNull,
// which AppKit then tries to draw and throws.
const CLEARICON_JS = `
ObjC.import('AppKit');
function run(argv) {
  return $.NSWorkspace.sharedWorkspace.setIconForFileOptions($(), $(argv[0]), 0) ? 'OK' : 'ERR clear-failed';
}`;

// Claude ships one .icns in Resources; the exact filename has changed across
// releases, so take the first rather than hardcoding it.
export function findAppIcns(appPath) {
  const res = path.join(appPath, "Contents", "Resources");
  if (!fileExists(res)) return null;
  for (const f of fs.readdirSync(res)) {
    if (f.toLowerCase().endsWith(".icns")) return path.join(res, f);
  }
  return null;
}

// ---- Clone lifecycle -------------------------------------------------------

function appVersion(appPath) {
  const plist = path.join(appPath, "Contents", "Info.plist");
  if (!fileExists(plist)) return null;
  try {
    return execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleShortVersionString", plist],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  } catch {
    return null;
  }
}

// Where a copy stands against the Claude.app it was built from:
//   "current"  same version
//   "behind"   the source is newer; rebuilding is an upgrade
//   "ahead"    the copy updated itself past its source; rebuilding would be
//              a downgrade, so leave it alone
//   "unknown"  a version could not be read; also leave it alone
// Compared numerically. Treating any difference as staleness is what made
// `doctor --fix` offer to replace a self-updated copy with an older build.
export function compareCloneVersions(cloneVersion, sourceVersion) {
  if (!cloneVersion || !sourceVersion) return "unknown";
  const c = compareVersions(cloneVersion, sourceVersion);
  if (c === 0) return "current";
  return c < 0 ? "behind" : "ahead";
}

export function cloneState(clonePath, claudeAppPath) {
  if (!fileExists(clonePath)) return "missing";
  return compareCloneVersions(appVersion(clonePath), appVersion(claudeAppPath));
}

// ---- Is a copy open? -------------------------------------------------------
//
// Rebuilding deletes the copy and writes a new one, and deleting an app while
// it runs can crash it. Rename moves the data folder, which a running Claude
// would keep writing to. So anything destructive asks first.

export function parseRunningCopies(psOutput, copyPath) {
  const needle = path.join(copyPath, "Contents", "MacOS") + path.sep;
  const found = [];
  for (const line of psOutput.split("\n")) {
    // Renderer/GPU helpers live in their own nested bundles under
    // Contents/Frameworks, never Contents/MacOS, so the needle already excludes
    // them. Matching on the word "Helper" as well would look like belt and
    // braces but would skip a profile actually named "Helper", and a profile
    // this check stays silent about is the exact failure it exists to catch.
    if (!line.includes(needle)) continue;
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (match) found.push({ pid: match[1], command: match[2] });
  }
  return found;
}

export function psSnapshot() {
  try {
    // -ww: never truncate. A long command line cut short would hide the
    // --user-data-dir at its end, which is the thing being looked for.
    return execFileSync("ps", ["-axww", "-o", "pid=,command="], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return "";
  }
}

export function runningCopies(copyPath, psOutput = psSnapshot()) {
  return parseRunningCopies(psOutput, copyPath);
}

export function cloneIsRunning(clonePath, psOutput = psSnapshot()) {
  return runningCopies(clonePath, psOutput).length > 0;
}

// ---- One update of a copy at a time ------------------------------------------
//
// The launcher and the background updater both rebuild copies. Two of them on
// the same copy would delete each other's half-made folders, so each takes a
// lock first: a folder beside the copy holding the owner's pid.
//
// Taking it is atomic. The folder is made under a unique name with the pid
// already inside, then renamed to <copy>.lock. A rename onto a folder that
// is not empty fails, and a lock is never empty, so exactly one process gets
// it, and every lock anyone can see has its pid.
//
// A lock is stale only when its owner is gone: no process has that pid, or
// the one that has it started after the lock was made (the pid was reused).
// An owner that is still running keeps its lock however long it takes.
// Taking over a stale lock is atomic too. It is renamed to a unique name
// first, so of two processes that both judged it stale only one moves it.
// The one that moved it judges it again: if another process had already
// replaced the stale lock with a fresh one, that is what was moved, and it
// is put straight back, never deleted.
//
// The same protocol is written twice, here for Node (doctor --fix, add,
// color, rename, remove) and in HELPER_JS (src/launchhelper.js) for the
// launcher and the sweep. The format is the contract: `<copy>.lock/pid`.

// A lock with no pid file was not made by this protocol (by hand, or by an
// older build part-way through making one): stale once it is this old.
const EMPTY_LOCK_STALE_MS = 30 * 1000;
// ps reports start times to the second.
const PID_REUSE_SLACK_MS = 2000;

export function cloneLockPath(clonePath) {
  return clonePath + ".lock";
}

// ps's elapsed time, [[dd-]hh:]mm:ss, in seconds, or null if unreadable.
// (macOS ps has no etimes.)
export function parseElapsed(text) {
  let t = String(text).trim();
  let days = 0;
  const dash = t.indexOf("-");
  if (dash >= 0) {
    days = Number(t.slice(0, dash));
    t = t.slice(dash + 1);
  }
  const parts = t.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || !Number.isInteger(days) || !parts.every(Number.isInteger)) return null;
  return days * 86400 + parts.reduce((acc, x) => acc * 60 + x, 0);
}

// null when no process has this pid; otherwise when it started (ms since the
// epoch), or null for the time when ps cannot say.
function processInfo(pid) {
  let out;
  try {
    out = execFileSync("/bin/ps", ["-o", "etime=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null; // ps exits 1 when there is no such process
  }
  const secs = parseElapsed(out);
  return { startMs: secs === null ? null : Date.now() - secs * 1000 };
}

// `holder(pid)` is processInfo; tests pass their own. `now` only ages a lock
// with no pid file: an owner that is running keeps its lock at any age.
export function cloneLockIsStale(lockPath, { now = Date.now(), holder = processInfo } = {}) {
  let made;
  let pid = NaN;
  try {
    const pidFile = path.join(lockPath, "pid");
    pid = parseInt(fs.readFileSync(pidFile, "utf8"), 10);
    made = fs.statSync(pidFile).mtimeMs;
  } catch {
    // No pid file: see EMPTY_LOCK_STALE_MS.
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    try {
      return now - fs.statSync(lockPath).mtimeMs > EMPTY_LOCK_STALE_MS;
    } catch {
      return false; // no lock at all is not a stale one
    }
  }
  const info = holder(pid);
  if (!info) return true;
  return info.startMs !== null && info.startMs > made + PID_REUSE_SLACK_MS;
}

function tempName(lock, kind) {
  return `${lock}.${kind}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
}

// true: ours. false: someone else's.
function createLock(lock) {
  const tmp = tempName(lock, "new");
  fs.mkdirSync(tmp);
  try {
    fs.writeFileSync(path.join(tmp, "pid"), String(process.pid), "utf8");
    fs.renameSync(tmp, lock);
    return true;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (e.code === "ENOTEMPTY" || e.code === "EEXIST") return false;
    throw e;
  }
}

// Clear a lock judged stale. Returns whether it is gone (by us or another).
// Exported for the tests.
export function clearStaleLock(lock) {
  const moved = tempName(lock, "stale");
  try {
    fs.renameSync(lock, moved);
  } catch (e) {
    if (e.code === "ENOENT") return true; // another process cleared it first
    throw e;
  }
  if (cloneLockIsStale(moved)) {
    fs.rmSync(moved, { recursive: true, force: true });
    return true;
  }
  // A fresh lock, made after we looked: put it back for its owner.
  try {
    fs.renameSync(moved, lock);
  } catch {
    // A third process took the lock in the instant it was away. Its owner
    // has lost it; nothing would ever look at this name again.
    fs.rmSync(moved, { recursive: true, force: true });
  }
  return false;
}

// Returns a release function, or null if another process holds the lock.
export function tryCloneLock(clonePath) {
  const lock = cloneLockPath(clonePath);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createLock(lock)) {
      return () => {
        try {
          if (fs.readFileSync(path.join(lock, "pid"), "utf8") === String(process.pid)) {
            fs.rmSync(lock, { recursive: true, force: true });
          }
        } catch {
          // Already gone; cleaned up by hand.
        }
      };
    }
    if (attempt > 0 || !cloneLockIsStale(lock) || !clearStaleLock(lock)) return null;
  }
  return null;
}

// Whether a live process holds this copy's lock right now: an update is in
// progress, and what it leaves beside the copy is not a cut-off update.
export function cloneLockHeld(clonePath) {
  const lock = cloneLockPath(clonePath);
  return fileExists(lock) && !cloneLockIsStale(lock);
}

// tryCloneLock, but willing to wait for a holder that is mid-update: a
// launcher or sweep is done in seconds. For commands that cannot simply skip
// the copy (remove, rename). Returns a release function, or null on timeout.
export function waitForCloneLock(clonePath, timeoutMs = 30 * 1000) {
  const deadline = Date.now() + timeoutMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const release = tryCloneLock(clonePath);
    if (release || Date.now() >= deadline) return release;
    Atomics.wait(nap, 0, 0, 250); // a synchronous sleep; these commands are synchronous
  }
}

// Thrown by the commands that change a copy when its lock stays held, so a
// caller such as doctor can tell "busy, try later" from a real failure.
export class CloneBusyError extends Error {
  constructor(clonePath) {
    super(`its copy of Claude is being updated right now; run this again in a minute`);
    this.code = "CLONE_BUSY";
    this.clonePath = clonePath;
  }
}

// True when the copy needs building: missing, or older than its source.
export function cloneIsStale(clonePath, claudeAppPath) {
  const state = cloneState(clonePath, claudeAppPath);
  return state === "missing" || state === "behind";
}

export function cloneVersions(clonePath, claudeAppPath) {
  return { clone: appVersion(clonePath), source: appVersion(claudeAppPath) };
}

// Create (or refresh) a profile's coloured clone. Returns the clone path.
export function ensureColoredClone({ name, claudeAppPath, color, force = false }) {
  // A null colour is allowed: every Desktop profile gets its own bundle so the
  // launcher can target it specifically, and the tint is an optional extra on
  // top. Without a dedicated bundle there is no way to tell "this profile's
  // Claude" apart from any other, which is what forced `open -n` and made
  // every Dock click stack up another window.
  if (color !== null && color !== undefined && !isColor(color)) {
    throw new Error(`Unknown colour: ${color}`);
  }
  if (!fileExists(claudeAppPath)) {
    throw new Error(`Claude.app not found at ${claudeAppPath}`);
  }

  const clonePath = clonePathFor(name);
  // The launcher or the background updater may be rebuilding this copy right
  // now; deleting it underneath them would leave neither copy whole.
  const release = tryCloneLock(clonePath);
  if (!release) throw new CloneBusyError(clonePath);
  try {
    // Never rebuild a copy that is open: the delete below would pull the app
    // out from under it. Keeping the current copy is always safe, and the
    // launcher rebuilds it on the first click after it is quit.
    const rebuild = (force || cloneIsStale(clonePath, claudeAppPath)) && !cloneIsRunning(clonePath);
    if (rebuild) {
      fs.mkdirSync(CLONE_PARENT, { recursive: true });
      if (fileExists(clonePath)) fs.rmSync(clonePath, { recursive: true, force: true });
      // -c asks for an APFS clone; fall back to a real copy on other filesystems.
      try {
        execFileSync("/bin/cp", ["-Rc", claudeAppPath, clonePath]);
      } catch {
        execFileSync("/bin/cp", ["-R", claudeAppPath, clonePath]);
      }
    }

    // Tint from the copy's own icon, not the source's. A copy that updated
    // itself can be a newer build than /Applications, and its icon is the one
    // that belongs on its tile. A copy kept as it was is never tinted in
    // place (see repaintClone); we already hold its lock.
    if (color && rebuild) applyColor(clonePath, clonePath, color);
    else if (color) repaintCloneLocked(clonePath, color);
  } finally {
    release();
  }
  return clonePath;
}

// Did the tint survive? A custom icon on a directory is two things, and
// Finder needs both: an `Icon\r` file inside it holding the image, and the
// kHasCustomIcon bit (0x0400) in the directory's FinderInfo flags. An update
// swaps the whole bundle directory, which drops both.
export function finderInfoHasCustomIcon(hexDump) {
  // `xattr -px` prints space-separated hex bytes across lines. The Finder
  // flags are big-endian bytes 8 and 9; kHasCustomIcon is 0x04 in byte 8.
  const bytes = String(hexDump || "").trim().split(/\s+/).filter(Boolean);
  if (bytes.length < 10) return false;
  const hi = parseInt(bytes[8], 16);
  return Number.isFinite(hi) && (hi & 0x04) !== 0;
}

export function hasCustomIcon(appPath) {
  if (!fileExists(path.join(appPath, "Icon\r"))) return false;
  try {
    return finderInfoHasCustomIcon(
      execFileSync("/usr/bin/xattr", ["-px", "com.apple.FinderInfo", appPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
    );
  } catch {
    return false; // no FinderInfo at all means no custom icon
  }
}

// ---- Which colour is it really? ---------------------------------------------

// argv: <custom icon .icns> <Claude's own .icns> <hue>... Prints how far the
// first is from the second under each rotation: the average difference per
// colour channel over a grid of points, 0 (the same) to 1.
const TINTGAP_JS = `
ObjC.import('AppKit');
ObjC.import('CoreImage');
function grid(ci) {
  var rep = $.NSCIImageRep.imageRepWithCIImage(ci);
  var img = $.NSImage.alloc.initWithSize(rep.size);
  img.addRepresentation(rep);
  var b = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  var w = b.pixelsWide, h = b.pixelsHigh, out = [];
  for (var i = 0; i < 24; i++) for (var j = 0; j < 24; j++) {
    var c = b.colorAtXY(Math.floor((i + 0.5) * w / 24), Math.floor((j + 0.5) * h / 24)).colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);
    var a = c.isNil() ? 0 : c.alphaComponent;
    if (a === 0) out.push(0, 0, 0);
    else out.push(c.redComponent * a, c.greenComponent * a, c.blueComponent * a);
  }
  return out;
}
function run(argv) {
  var ci = argv.slice(0, 2).map(function (p) { return $.CIImage.imageWithData($.NSData.dataWithContentsOfFile(p)); });
  var shown = grid(ci[0]);
  return argv.slice(2).map(function (deg) {
    var f = $.CIFilter.filterWithName('CIHueAdjust');
    f.setDefaults;
    f.setValueForKey(ci[1], 'inputImage');
    f.setValueForKey($.NSNumber.numberWithDouble(parseFloat(deg) * Math.PI / 180), 'inputAngle');
    var sum = 0;
    grid(f.valueForKey('outputImage')).forEach(function (v, i) { sum += Math.abs(v - shown[i]); });
    return sum / shown.length;
  }).join(' ');
}`;

// Our own tint reads back as 0.0000; the two closest colours (pink and red)
// are 0.033 apart. Above this it is not one of our tints. See shownColor.
const TINT_MATCH = 0.015;

// How far an app's custom icon is from each of our tints, by colour name, or
// null when it has none or it cannot be read. Read from the icon itself, not
// through NSWorkspace, which can answer from a cache.
export function tintGaps(appPath, iconApp = appPath) {
  const icns = findAppIcns(iconApp);
  if (!icns || !hasCustomIcon(appPath)) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-hue-"));
  try {
    // A resource fork: data offset at byte 0, then a length and the .icns.
    const fork = fs.readFileSync(path.join(appPath, "Icon\r", "..namedfork", "rsrc"));
    const at = fork.readUInt32BE(0);
    const file = path.join(tmp, "i.icns");
    fs.writeFileSync(file, fork.subarray(at + 4, at + 4 + fork.readUInt32BE(at)));
    const names = Object.keys(COLORS);
    const gaps = runJxa(TINTGAP_JS, [file, icns, ...names.map((n) => String(COLORS[n]))]).split(" ").map(Number);
    if (gaps.length !== names.length || !gaps.every(Number.isFinite)) return null;
    return Object.fromEntries(names.map((n, i) => [n, gaps[i]]));
  } catch {
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The colour this tool gave an app, read off its icon, or null. An icon that
// is none of our tints is the user's own, pasted in Get Info as the README
// describes: it is null too, so nothing treats it as a wrong colour and
// removes it. `iconApp` supplies Claude's untinted icon.
export function shownColor(appPath, iconApp = appPath) {
  const gaps = tintGaps(appPath, iconApp);
  if (!gaps) return null;
  const [name, gap] = Object.entries(gaps).reduce((a, b) => (b[1] < a[1] ? b : a));
  return gap < TINT_MATCH ? name : null;
}

export function applyColor(clonePath, claudeAppPath, color) {
  const icns = findAppIcns(claudeAppPath);
  if (!icns) throw new Error("No .icns found inside Claude.app");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-icon-"));
  const png = path.join(tmp, "tinted.png");
  try {
    const tinted = runJxa(TINT_JS, [icns, png, String(COLORS[color])]);
    if (tinted !== "OK") throw new Error(`Could not tint the icon: ${tinted}`);
    const set = runJxa(SETICON_JS, [png, clonePath]);
    if (set !== "OK") throw new Error(`Could not apply the icon: ${set}`);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}

// A colour change waiting for the copy to be closed. The launch helper applies
// the launcher's colour on the next click when it finds this, and removes it.
export function pendingColorPath(clonePath) {
  return `${clonePath}.recolor`;
}

// Give a copy a colour, or with null its standard icon. Once a copy has been
// opened or has updated itself, macOS (App Management) refuses writes inside
// the bundle, so an icon cannot be changed in place; trying even deletes the
// icon that is there. A copy of it can be tinted, then swapped in.
// Returns "done", or "open" when the copy is running: it is left alone, and
// its launcher makes the change the next time it is opened.
//
// Under the copy's lock, since it swaps the copy as an update does: an update
// in progress finishes first (it re-reads the colour once it has the lock, so
// it builds with this one). Throws CloneBusyError if that takes too long.
export function repaintClone(clonePath, color, { timeoutMs } = {}) {
  const release = waitForCloneLock(clonePath, timeoutMs);
  if (!release) throw new CloneBusyError(clonePath);
  try {
    return repaintCloneLocked(clonePath, color);
  } finally {
    release();
  }
}

// repaintClone for a caller that already holds the lock.
function repaintCloneLocked(clonePath, color) {
  if (cloneIsRunning(clonePath)) {
    fs.writeFileSync(pendingColorPath(clonePath), "", "utf8");
    return "open";
  }
  const tmp = `${clonePath}.refreshing`;
  const old = `${clonePath}.previous`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    try {
      execFileSync("/bin/cp", ["-Rc", clonePath, tmp], { stdio: "pipe" });
    } catch {
      execFileSync("/bin/cp", ["-R", clonePath, tmp], { stdio: "pipe" });
    }
    if (color) applyColor(tmp, tmp, color);
    else removeCustomIcon(tmp);
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(clonePath, old);
    try {
      fs.renameSync(tmp, clonePath);
    } catch (e) {
      fs.renameSync(old, clonePath);
      throw e;
    }
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  try {
    fs.rmSync(old, { recursive: true, force: true });
  } catch {
    // The new copy is in place; the launcher clears the leftover.
  }
  fs.rmSync(pendingColorPath(clonePath), { force: true });
  return "done";
}

// Back to the bundle's own icon. Used when a profile's colour is removed.
export function removeCustomIcon(appPath) {
  const r = runJxa(CLEARICON_JS, [appPath]);
  if (r !== "OK") throw new Error(`Could not remove the icon: ${r}`);
}

// Deletes the copy, and anything a cut-off update left beside it, under the
// copy's lock so a launcher or sweep cannot be rebuilding it at the time.
export function removeClone(name, { timeoutMs } = {}) {
  const p = clonePathFor(name);
  // .recolor is a colour change waiting for the copy to be closed.
  const leftovers = [".refreshing", ".previous", ".recolor"].map((s) => p + s);
  if (!fileExists(p) && !leftovers.some((x) => fileExists(x))) return false;
  const release = waitForCloneLock(p, timeoutMs);
  if (!release) throw new CloneBusyError(p);
  try {
    for (const x of [p, ...leftovers]) fs.rmSync(x, { recursive: true, force: true });
  } finally {
    release();
  }
  return true;
}

export function describeClone(name) {
  return tildify(clonePathFor(name));
}
