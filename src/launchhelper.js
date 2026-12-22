// The launch helper: what a profile's launcher runs when you click it, and
// what the optional background updater runs on a timer (see src/updater.js).
//
// Three jobs, all done at the moment you reach for the profile:
//
//   1. Keep the profile's copy of Claude current. Copies no longer update
//      themselves (see src/updates.js), so when /Applications/Claude.app has
//      moved ahead, the helper rebuilds the copy from it, re-applies the
//      colour, and then opens it. About a second, once per Claude update.
//   2. Catch the profile running on the wrong account. A copy started any way
//      other than through its launcher (a pinned window tile, Spotlight, a
//      Login Item, an update relaunch) has no --user-data-dir and shows the
//      default account. Clicking the launcher used to just bring that window
//      forward. Now it asks whether to quit it and reopen it properly.
//   3. Put a lost colour back. A copy started without its launcher is out of
//      reach of the update block, so it can update itself, and that drops the
//      colour while leaving the version current. Comparing versions alone
//      never noticed, and the profile stayed uncoloured on every later click.
//
// It is JavaScript for Automation, run by `osascript -l JavaScript`, which
// ships with macOS. Launchers are started from the Dock, which does not get
// the shell's PATH, so anything that needed Node would work on the author's
// machine and fail everywhere else. Everything here is macOS's own: plist
// reading, APFS copies, the Core Image hue filter, NSWorkspace for the icon,
// NSRunningApplication to quit one specific copy.
//
// The helper must never be the reason Claude does not open. Every failure is
// logged and falls through to opening the copy as it is, and the launcher
// itself falls back to its plain `open` line if the helper file is missing.
//
// Run with `--sweep` (#34), the same file updates every profile's copy in one
// go without opening anything. That is the background updater's whole job,
// and it reuses refresh() and recover() below rather than a second copy of
// them: one implementation of "build beside, swap, roll back" is one to get
// right. A copy that is open is never touched; it is left for a later sweep,
// or for its launcher, once it has been quit.

import fs from "node:fs";
import path from "node:path";
import { HOME, fileExists, registryPathFrom } from "./util.js";
import { COLORS, CLONE_PARENT } from "./appclone.js";

// Bump when HELPER_JS changes, so doctor can tell a stale copy on disk.
export const HELPER_VERSION = 5;

export const TOOL_DIR = path.join(HOME, "Library", "Application Support", "claude-multiprofile");
export const HELPER_PATH = path.join(TOOL_DIR, "bin", "launch.js");
export const LAUNCH_LOG = path.join(TOOL_DIR, "launch.log");

// What compileApp needs to route a launcher through the helper.
export function helperSpecFor({ sourceAppPath, color, appPath }) {
  return {
    path: HELPER_PATH,
    source: sourceAppPath,
    hue: color && Object.prototype.hasOwnProperty.call(COLORS, color) ? String(COLORS[color]) : "",
    label: path.basename(appPath, ".app"),
  };
}

export function helperState() {
  if (!fileExists(HELPER_PATH)) return "missing";
  try {
    return fs.readFileSync(HELPER_PATH, "utf8") === HELPER_JS ? "current" : "outdated";
  } catch {
    return "missing";
  }
}

// Returns "installed", "updated", or "current".
export function installHelper() {
  const before = helperState();
  if (before === "current") return "current";
  fs.mkdirSync(path.dirname(HELPER_PATH), { recursive: true });
  fs.writeFileSync(HELPER_PATH, HELPER_JS, "utf8");
  return before === "missing" ? "installed" : "updated";
}

// Recent helper log lines, newest last. Each line is
// "YYYY-MM-DD HH:MM:SS <label>: <LEVEL> <message>".
export function recentLaunchLog({ sinceMs = 7 * 24 * 3600 * 1000, levels = null } = {}) {
  let text;
  try {
    text = fs.readFileSync(LAUNCH_LOG, "utf8");
  } catch {
    return [];
  }
  const cutoff = Date.now() - sinceMs;
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*?): (INFO|WARN|ERROR) (.*)$/);
      if (!m) return null;
      return { at: new Date(m[1].replace(" ", "T")).getTime(), label: m[2], level: m[3], message: m[4], line };
    })
    .filter((e) => e && e.at >= cutoff && (!levels || levels.includes(e.level)));
}

// The newest update a launcher started and never finished: an "updating" line
// with no outcome after it. Only a helper that died part-way leaves one, since
// the success, failure and postponed paths each log a line of their own.
export function unfinishedRefresh(label, entries = recentLaunchLog()) {
  let pending = null;
  for (const e of entries) {
    if (e.label !== label) continue;
    if (e.message.startsWith("updating the copy from ")) pending = e;
    else if (/^(updated the copy|could not update the copy|postponed updating the copy)/.test(e.message)) pending = null;
  }
  return pending;
}

// Folders an update leaves beside the copy only when it is cut off part-way.
export function refreshLeftovers(clonePath) {
  return [".refreshing", ".previous"].map((s) => clonePath + s).filter((p) => fileExists(p));
}

// ---- The helper itself -------------------------------------------------------
//
// argv: <clone> <source> <hue|""> <dataDir> <label> <open args...>
// The open args are passed straight to /usr/bin/open as an array, so no path
// is ever re-parsed by a shell.
//
// argv: --sweep <profiles.json> <copies folder> <status.json>
// The background updater's form: update every profile's copy that is behind
// and not open, open nothing, and record what happened in <status.json>.
// A launcher's first argument is an absolute path, so it can never be this.
//
// CMP_LAUNCH_DRY_RUN=1 prints the decision instead of acting.
// CMP_LAUNCH_ASSUME=reopen|leave answers the wrong-account question without a
// dialog. CMP_LOCK_WAIT=<seconds> shortens how long a launcher waits for
// another update of its copy to finish. All three exist so the decisions can
// be tested without clicking.

export const HELPER_JS = `// claude-multiprofile launch helper v${HELPER_VERSION}
// Written by claude-multiprofile; rewritten by \`claude-multiprofile doctor --fix\`.
// Keeps this profile's copy of Claude current and catches it running on the
// wrong account; with --sweep, updates every profile's closed copy in the
// background. See src/launchhelper.js in the claude-multiprofile repo.
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('CoreImage');

var app = Application.currentApplication();
app.includeStandardAdditions = true;
var fm = $.NSFileManager.defaultManager;
var LOG = null; // set in run(): CMP_LAUNCH_LOG (tests) or the tool's own log
var LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
var label = 'launcher';
var lastError = '';
// Same table as COLORS in src/appclone.js. An update reads the profile's
// colour from the registry once it holds the copy's lock, so a \`color\` run
// while it waited is not undone by the colour it started with.
var HUES = ${JSON.stringify(COLORS)};
var PROFILE_NAME = /^[a-z0-9][a-z0-9-]*$/;
// Where the tool kept them when it wrote this file. A launcher's copy is
// matched by its full path, so a copy anywhere else (a test's) never is.
var REGISTRY = ${JSON.stringify(registryPathFrom())};
var CLONES = ${JSON.stringify(CLONE_PARENT)};

function env(name) {
  var v = $.NSProcessInfo.processInfo.environment.objectForKey(name);
  return v.isNil() ? '' : v.js;
}
function logPath() {
  if (!LOG) LOG = env('CMP_LAUNCH_LOG') || ($.NSHomeDirectory().js + '/Library/Application Support/claude-multiprofile/launch.log');
  return LOG;
}
function q(s) { return "'" + String(s).replace(/'/g, "'\\\\''") + "'"; }
function exists(p) { return fm.fileExistsAtPath(p); }
function pad(n) { return (n < 10 ? '0' : '') + n; }

function log(level, msg) {
  // A dry run reports; it must not leave entries for doctor to find.
  if (env('CMP_LAUNCH_DRY_RUN') === '1') return;
  try {
    var d = new Date();
    var line = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + ' ' +
      label + ': ' + level + ' ' + String(msg).replace(/[\\r\\n]+/g, ' ') + '\\n';
    var data = $(line).dataUsingEncoding($.NSUTF8StringEncoding);
    var LOG_ = logPath();
    if (!exists(LOG_)) { data.writeToFileAtomically(LOG_, true); return; }
    var attrs = fm.attributesOfItemAtPathError(LOG_, null);
    if (!attrs.isNil() && attrs.fileSize > 262144) {
      // Keep the log small: drop the older half.
      var old = $.NSString.stringWithContentsOfFileEncodingError(LOG_, $.NSUTF8StringEncoding, null).js || '';
      $(old.slice(old.length / 2)).writeToFileAtomicallyEncodingError(LOG_, true, $.NSUTF8StringEncoding, null);
    }
    var h = $.NSFileHandle.fileHandleForWritingAtPath(LOG_);
    h.seekToEndOfFile;
    h.writeData(data);
    h.closeFile;
  } catch (e) {}
}

function plistValue(appPath, key) {
  var d = $.NSDictionary.dictionaryWithContentsOfFile(appPath + '/Contents/Info.plist');
  if (d.isNil()) return null;
  var v = d.objectForKey(key);
  return v.isNil() ? null : v.js;
}
function version(appPath) { return plistValue(appPath, 'CFBundleShortVersionString'); }

// Only ever open Claude. If the path handed to us is anything else (a
// launcher, most dangerously this one), opening it would run the helper
// again and loop. A missing copy is different: open fails harmlessly.
function isClaude(appPath) {
  var id = plistValue(appPath, 'CFBundleIdentifier');
  return id === null || id.indexOf('com.anthropic.') === 0;
}
// The sweep acts on paths read from a file rather than ones a launcher was
// built with, so it wants positive proof, not just the absence of a
// contradiction.
function isClaudeStrict(appPath) {
  var id = plistValue(appPath, 'CFBundleIdentifier');
  return id !== null && id.indexOf('com.anthropic.') === 0;
}

// Claude.app is signed, so a copy of it can be checked: a copy taken while
// Claude was replacing itself fails, where its version number alone might
// not. An unsigned source (a stand-in in the tests) has nothing to check.
function checkSignature(source, built) {
  if (!exists(source + '/Contents/_CodeSignature')) return;
  try { app.doShellScript('/usr/bin/codesign --verify ' + q(built)); }
  catch (e) { throw new Error('the copy does not pass its code signature check (was Claude.app being updated?)'); }
}

// ---- One update of a copy at a time (see tryCloneLock in src/appclone.js,
// which explains the protocol; this is the same one, for the launcher and
// the sweep)
var EMPTY_LOCK_STALE_SECONDS = 30;
var PID_REUSE_SLACK_SECONDS = 2;
function myPid() { return String($.NSProcessInfo.processInfo.processIdentifier); }
function readText(p) {
  var s = $.NSString.stringWithContentsOfFileEncodingError(p, $.NSUTF8StringEncoding, null);
  return s.isNil() ? null : s.js;
}
function ageOf(p) {
  var attrs = fm.attributesOfItemAtPathError(p, null);
  return attrs.isNil() ? null : -attrs.fileModificationDate.timeIntervalSinceNow;
}
// ps's elapsed time, [[dd-]hh:]mm:ss, in seconds, or null.
function elapsedSeconds(text) {
  var t = String(text).trim(), days = 0, dash = t.indexOf('-');
  if (dash >= 0) { days = Number(t.slice(0, dash)); t = t.slice(dash + 1); }
  var parts = t.split(':').map(Number);
  if (parts.length < 2 || parts.length > 3 || !(days >= 0) || parts.some(function (x) { return !(x >= 0); })) return null;
  return days * 86400 + parts.reduce(function (acc, x) { return acc * 60 + x; }, 0);
}
function lockIsStale(lk) {
  var pid = parseInt(readText(lk + '/pid') || '', 10);
  if (!(pid > 0)) {
    var age = ageOf(lk);
    return age !== null && age > EMPTY_LOCK_STALE_SECONDS;
  }
  var out;
  try { out = app.doShellScript('/bin/ps -o etime= -p ' + pid); }
  catch (e) { return true; } // no such process
  var ran = elapsedSeconds(out), made = ageOf(lk + '/pid');
  // A process younger than the lock is not the one that made it.
  return ran !== null && made !== null && ran + PID_REUSE_SLACK_SECONDS < made;
}
function tempName(lk, kind) {
  return lk + '.' + kind + '-' + myPid() + '-' + Math.random().toString(36).slice(2, 10);
}
// true: ours. false: someone else's. null: the folder cannot be written.
function createLock(lk) {
  var tmp = tempName(lk, 'new');
  if (!fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(tmp, false, $(), null)) return null;
  if ($(myPid()).writeToFileAtomicallyEncodingError(tmp + '/pid', true, $.NSUTF8StringEncoding, null) &&
      fm.moveItemAtPathToPathError(tmp, lk, null)) return true;
  fm.removeItemAtPathError(tmp, null);
  return false;
}
// Move it aside, judge it again, and put it back if it turns out to be a
// fresh lock someone took after we looked. Returns whether it is gone.
function clearStaleLock(lk) {
  var moved = tempName(lk, 'stale');
  if (!fm.moveItemAtPathToPathError(lk, moved, null)) return !exists(lk);
  if (lockIsStale(moved)) {
    try { app.doShellScript('/bin/rm -rf ' + q(moved)); } catch (e) {}
    return true;
  }
  if (!fm.moveItemAtPathToPathError(moved, lk, null)) {
    try { app.doShellScript('/bin/rm -rf ' + q(moved)); } catch (e) {}
  }
  return false;
}
function takeLock(clone, waitSeconds) {
  var lk = clone + '.lock';
  var deadline = Date.now() + waitSeconds * 1000;
  var vanished = 0;
  for (;;) {
    var got = createLock(lk);
    if (got) return true;
    if (got === null) {
      log('WARN', 'could not create ' + lk + '; updating without it is unsafe, so not updating');
      return false;
    }
    // Not created, yet no lock there: its holder released it just then.
    if (!exists(lk) && ++vanished <= 3) continue;
    if (lockIsStale(lk) && clearStaleLock(lk)) {
      log('WARN', 'an earlier update left its lock behind; took it over');
      continue;
    }
    if (Date.now() >= deadline) return false;
    delay(0.25);
  }
}
function releaseLock(clone) {
  var lk = clone + '.lock';
  if (readText(lk + '/pid') === myPid()) {
    try { app.doShellScript('/bin/rm -rf ' + q(lk)); } catch (e) {}
  }
}

// The profile's colour as the registry says now, as a hue ('' for none), or
// \`fallback\` when the registry cannot say: unreadable, or no profile whose
// copy is this one. Called with the copy's lock held.
function hueNow(registryPath, clonesDir, clone, fallback) {
  var reg = readJson(registryPath);
  if (!reg || !(reg.profiles instanceof Array)) return fallback;
  for (var i = 0; i < reg.profiles.length; i++) {
    var p = reg.profiles[i];
    if (!p || !p.desktop || !PROFILE_NAME.test(String(p.name))) continue;
    if (clonesDir + '/Claude ' + p.name + '.app' !== clone) continue;
    return Object.prototype.hasOwnProperty.call(HUES, p.desktop.color) ? String(HUES[p.desktop.color]) : '';
  }
  return fallback;
}

function compare(a, b) {
  var x = String(a).split('.'), y = String(b).split('.');
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    var p = parseInt(x[i] || '0', 10), r = parseInt(y[i] || '0', 10);
    if (p < r) return -1;
    if (p > r) return 1;
  }
  return 0;
}

// Main processes of this copy, with their command lines. Helper processes
// live under Contents/Frameworks, so matching Contents/MacOS/ excludes them.
function running(clone) {
  var out = app.doShellScript('/bin/ps -axww -o pid=,command=');
  var needle = clone + '/Contents/MacOS/';
  var found = [];
  out.split(/[\\r\\n]+/).forEach(function (line) {
    var m = line.match(/^\\s*(\\d+)\\s+(.*)$/);
    if (m && m[2].indexOf(needle) === 0) found.push({ pid: parseInt(m[1], 10), command: m[2] });
  });
  return found;
}

function onProfile(command, dataDir) {
  // Followed by a space or the end, so Claude-WORK never matches Claude-WORK2.
  var flag = ' --user-data-dir=' + dataDir;
  var i = command.indexOf(flag);
  if (i < 0) return false;
  var next = command.charAt(i + flag.length);
  return next === '' || next === ' ';
}

function tint(appPath, hue) {
  var res = appPath + '/Contents/Resources';
  var names = ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(res, null)) || [];
  var icns = null;
  for (var i = 0; i < names.length; i++) {
    if (names[i].toLowerCase().slice(-5) === '.icns') { icns = res + '/' + names[i]; break; }
  }
  if (!icns) throw new Error('no .icns in the copy');
  var data = $.NSData.dataWithContentsOfFile(icns);
  var ci = $.CIImage.imageWithData(data);
  if (ci.isNil()) throw new Error('icon is not an image');
  var f = $.CIFilter.filterWithName('CIHueAdjust');
  f.setDefaults;
  f.setValueForKey(ci, 'inputImage');
  f.setValueForKey($.NSNumber.numberWithDouble(parseFloat(hue) * Math.PI / 180), 'inputAngle');
  // Same route as the tool's own tint (src/appclone.js): render the filter
  // into a bitmap before handing it to NSWorkspace.
  var rep = $.NSCIImageRep.imageRepWithCIImage(f.valueForKey('outputImage'));
  var img = $.NSImage.alloc.initWithSize(rep.size);
  img.addRepresentation(rep);
  var bmp = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  var out = $.NSImage.alloc.initWithSize(bmp.size);
  out.addRepresentation(bmp);
  var ok = $.NSWorkspace.sharedWorkspace.setIconForFileOptions(out, appPath, 0);
  if (!ok) throw new Error('could not set the icon');
}

// Build a copy of \`from\` beside the clone, tint it, and swap it in once it is
// complete, so a failure at any step leaves the old copy exactly as it was.
// Callers hold the copy's lock (takeLock).
//
// checks, for the background updater: verify(tmp) runs on the untinted copy
// (a custom icon is unsealed content, so the signature is checked before it)
// and throws to fail; holdBack() runs just before the swap and returns true to
// leave the old copy in place. Returns true when it was held back.
function replace(clone, from, want, hue, checks) {
  var tmp = clone + '.refreshing', old = clone + '.previous';
  if (exists(tmp)) app.doShellScript('/bin/rm -rf ' + q(tmp));
  try {
    try { app.doShellScript('/bin/cp -Rc ' + q(from) + ' ' + q(tmp)); }
    catch (e) { app.doShellScript('/bin/cp -R ' + q(from) + ' ' + q(tmp)); }
    if (version(tmp) !== want) throw new Error('the copy came out as ' + version(tmp) + ', not ' + want);
    if (checks) checks.verify(tmp);
    if (hue) tint(tmp, hue);
    // A nil image takes the old colour off.
    else if (exists(tmp + '/Icon\\r')) $.NSWorkspace.sharedWorkspace.setIconForFileOptions($(), tmp, 0);
    if (checks && checks.holdBack()) {
      app.doShellScript('/bin/rm -rf ' + q(tmp));
      return true;
    }
    if (exists(old)) app.doShellScript('/bin/rm -rf ' + q(old));
    app.doShellScript('/bin/mv ' + q(clone) + ' ' + q(old));
    try { app.doShellScript('/bin/mv ' + q(tmp) + ' ' + q(clone)); }
    catch (e) { app.doShellScript('/bin/mv ' + q(old) + ' ' + q(clone)); throw e; }
  } catch (e) {
    try { if (exists(tmp)) app.doShellScript('/bin/rm -rf ' + q(tmp)); } catch (e2) {}
    throw e;
  }
  // It carries the launcher's colour now, so a waiting change is done.
  try { app.doShellScript('/bin/rm -f ' + q(clone + '.recolor')); } catch (e) {}
  // The new copy is in place; a leftover is not a failure. recover() retries.
  try { app.doShellScript('/bin/rm -rf ' + q(old)); }
  catch (e) { log('WARN', 'could not remove the previous copy: ' + e.message); }
  try { app.doShellScript(q(LSREGISTER) + ' -f ' + q(clone)); } catch (e) {}
  return false;
}

// Put the colour back when an update the copy ran on itself dropped it, or
// apply one that \`color\` was asked for while the copy was open. Only for a copy
// that is not open: the Dock reads the icon when the app starts. Never in
// place: once a copy has been opened, macOS (App Management) refuses writes
// inside the bundle. A copy of it is ours to tint. It is copied from itself,
// as it may be newer than the source.
function restoreTint(clone, hue) {
  var asked = exists(clone + '.recolor');
  if (!exists(clone) || (!asked && (!hue || exists(clone + '/Icon\\r')))) return;
  try {
    replace(clone, clone, version(clone), hue);
    log('INFO', asked ? 'changed the colour, as asked while it was open' : 'put the colour back; an update had removed it');
  } catch (e) {
    log('WARN', 'could not set the colour: ' + e.message);
  }
}

// An update cut off part-way (#13: a launcher that quit and took the helper
// with it) leaves folders behind. Put the copy back if the cut fell between
// the two moves, clear what is left, and say so, so a helper that dies is
// noticed on the next click instead of never.
function recover(clone) {
  var tmp = clone + '.refreshing', old = clone + '.previous';
  var interrupted = false;
  if (!exists(clone) && exists(old)) {
    app.doShellScript('/bin/mv ' + q(old) + ' ' + q(clone));
    log('WARN', 'an earlier update stopped between swapping the copies; put the previous copy back');
    interrupted = true;
  }
  if (exists(tmp)) {
    app.doShellScript('/bin/rm -rf ' + q(tmp));
    log('WARN', 'an earlier update stopped part-way; removed what it left behind');
    interrupted = true;
  }
  if (exists(old) && exists(clone)) app.doShellScript('/bin/rm -rf ' + q(old));
  return interrupted;
}

// Rebuild the copy from its source when the source is newer.
//
// After an interrupted attempt (see recover), this click opens the copy as it
// is and the next one updates it, so whatever cut the last attempt short, the
// profile still opens rather than failing the same way again.
//
// background (the sweep) adds two checks a launcher does not need: the new
// copy must pass Claude's code signature, since nobody is waiting and Claude
// may be replacing itself right then; and the copy must still be closed at
// the moment of the swap, since nothing stops someone opening it meanwhile.
// Callers hold the copy's lock (takeLock).
function refresh(clone, source, hue, interrupted, background) {
  lastError = '';
  var have = version(clone), want = version(source);
  if (!have || !want) {
    lastError = 'could not read versions (copy ' + have + ', source ' + want + ')';
    if (!background) log('WARN', lastError + '; opening as is');
    return 'unknown';
  }
  if (compare(have, want) >= 0) return 'current';
  if (env('CMP_LAUNCH_DRY_RUN') === '1') return 'would-refresh ' + have + ' -> ' + want;
  if (interrupted) {
    log('WARN', background
      ? 'left ' + have + ' as it is this time; the update to ' + want + ' happens on the next check'
      : 'opening ' + have + ' this time; the update to ' + want + ' happens on the next click');
    return 'deferred';
  }
  // Logged before any work, so a process that dies part-way still leaves a
  // line for doctor to find.
  log('INFO', 'updating the copy from ' + have + ' to ' + want + (background ? ' in the background' : ''));

  try {
    var held = replace(clone, source, want, hue, background ? {
      verify: function (tmp) { checkSignature(source, tmp); },
      holdBack: function () { return running(clone).length > 0 || exists(clone + '.lock/opened'); },
    } : null);
    if (held) {
      log('INFO', 'postponed updating the copy from ' + have + ' to ' + want + ': it was opened meanwhile');
      return 'pending-open';
    }
    log('INFO', 'updated the copy from ' + have + ' to ' + want);
    return 'refreshed';
  } catch (e) {
    lastError = e.message;
    log('ERROR', 'could not update the copy from ' + have + ' to ' + want + ': ' + e.message +
      (background ? '; kept ' + have : '; opening ' + have));
    return 'failed';
  }
}

function quit(pids) {
  pids.forEach(function (pid) {
    var ra = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (!ra.isNil()) ra.terminate;
  });
  for (var i = 0; i < 60; i++) {
    var alive = pids.filter(function (pid) {
      return !$.NSRunningApplication.runningApplicationWithProcessIdentifier(pid).isNil();
    });
    if (alive.length === 0) return true;
    delay(0.25);
  }
  return false;
}

function ask(message, buttons, defaultButton) {
  var assumed = env('CMP_LAUNCH_ASSUME');
  if (assumed) return assumed === 'reopen' ? defaultButton : buttons[0];
  app.activate();
  try {
    return app.displayDialog(message, {
      withTitle: label, buttons: buttons, defaultButton: defaultButton,
      cancelButton: buttons[0], withIcon: 'caution'
    }).buttonReturned;
  } catch (e) {
    return buttons[0];
  }
}

function open(args) {
  var t = $.NSTask.alloc.init;
  t.launchPath = '/usr/bin/open';
  t.arguments = $(args);
  t.launch;
  t.waitUntilExit;
}

// The launcher's update: recover from a cut-off one, then refresh, holding
// the copy's lock throughout so a background sweep cannot be halfway through
// the same copy. If one is, wait for it (it takes seconds); if it does not
// finish in time, open the copy as it is, as every other failure here does.
function refreshLocked(clone, source, hue) {
  var wait = parseFloat(env('CMP_LOCK_WAIT'));
  if (isNaN(wait)) wait = 30;
  if (!takeLock(clone, wait)) {
    // Tell the holder this copy is being opened: a background update checks
    // for this just before its swap, and backs off. ps alone would miss an
    // app that \`open\` has not started yet.
    if (exists(clone + '.lock')) {
      try { $('opened').writeToFileAtomicallyEncodingError(clone + '.lock/opened', true, $.NSUTF8StringEncoding, null); } catch (e) {}
    }
    // An update between its two moves has the copy at .previous for a
    // moment. Putting it back is the holder's job, not ours: give it time
    // to finish rather than open a path that is not there.
    var settle = Date.now() + Math.min(10, wait) * 1000;
    while (!exists(clone) && Date.now() < settle) delay(0.25);
    if (!exists(clone)) {
      log('ERROR', 'the copy is not at ' + clone + ' and another update of it is still running; not opening it');
      ask(label + ' is being updated right now. Try again in a minute.\\n\\n' +
        'If this keeps happening, run: claude-multiprofile doctor --fix', ['OK'], 'OK');
      return 'missing';
    }
    log('WARN', 'another update of this copy is still running; opening it as it is');
    return 'busy';
  }
  try {
    var interrupted = false;
    try { interrupted = recover(clone); }
    catch (e) { log('ERROR', 'could not clean up after an earlier update: ' + e.message); }
    // The launcher was built with the colour of its day; \`color\` may have
    // changed it since, even while this click waited for the lock.
    hue = hueNow(env('CMP_REGISTRY') || REGISTRY, env('CMP_CLONES') || CLONES, clone, hue);
    var r = refresh(clone, source, hue, interrupted, false);
    restoreTint(clone, hue);
    return r;
  } finally {
    releaseLock(clone);
  }
}

// ---- The background updater (--sweep) ---------------------------------------
//
// Every Desktop profile in the registry, one at a time. A copy that is current
// costs two plist reads; only one that is behind (or left half-updated) is
// locked, recovered and refreshed, exactly as its launcher would. One that is
// open is left alone and marked pending, and a later sweep picks it up once
// it has been quit. A failure is not retried for the same Claude version for
// an hour, so a copy that cannot be updated is not re-copied every check.

var RETRY_FAILED_AFTER_MS = 60 * 60 * 1000;

function readJson(p) {
  var t = readText(p);
  if (t === null) return null;
  try { return JSON.parse(t); } catch (e) { return undefined; }
}
function writeJson(p, value) {
  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(p.replace(/\\/[^\\/]*$/, ''), true, $(), null);
  $(JSON.stringify(value, null, 2) + '\\n').writeToFileAtomicallyEncodingError(p, true, $.NSUTF8StringEncoding, null);
}
function merge(a, b) {
  var o = {}, k;
  for (k in a) o[k] = a[k];
  for (k in b) o[k] = b[k];
  return o;
}

function sweepOne(p, clonesDir, prev, dry, now, registryPath) {
  var name = String(p.name);
  label = p.desktop.appPath ? String(p.desktop.appPath).replace(/\\/+$/, '').replace(/^.*\\//, '').replace(/\\.app$/, '') : 'Claude ' + name;
  var clone = clonesDir + '/Claude ' + name + '.app';
  var source = String(p.desktop.claudeAppPath);
  var hue = Object.prototype.hasOwnProperty.call(HUES, p.desktop.color) ? String(HUES[p.desktop.color]) : '';

  // Profiles from before v0.1.23 run the shared Claude.app: nothing to update.
  if (!exists(clone) && !exists(clone + '.previous')) return { state: 'no-copy' };
  if (!isClaudeStrict(source)) return { state: 'skipped', message: source + ' is not Claude' };
  var leftovers = exists(clone + '.refreshing') || exists(clone + '.previous');
  var have = version(clone), want = version(source);
  var base = { copy: have, source: want };
  if (!leftovers) {
    if (!have || !want) return merge(base, { state: 'unknown', message: 'could not read the versions' });
    if (compare(have, want) >= 0) return merge(base, { state: 'current' });
  }
  if (exists(clone) && !isClaudeStrict(clone)) return merge(base, { state: 'skipped', message: clone + ' is not a copy of Claude' });
  if (!exists(clone) && !isClaudeStrict(clone + '.previous')) return merge(base, { state: 'skipped', message: clone + '.previous is not a copy of Claude' });

  if (running(clone).length) {
    var wasPending = prev && prev.state === 'pending' && prev.reason === 'open';
    if (!wasPending) log('INFO', 'open, so its copy stays on ' + have + ' until it is quit; ' + want + ' is ready');
    return merge(base, { state: 'pending', reason: 'open', since: wasPending && prev.since ? prev.since : now });
  }
  if (!leftovers && prev && prev.state === 'failed' && prev.source === want && prev.failedAt &&
      Date.now() - Date.parse(prev.failedAt) < RETRY_FAILED_AFTER_MS) {
    return merge(base, { state: 'failed', failedAt: prev.failedAt, message: prev.message });
  }
  if (dry) return merge(base, { state: 'would-update' });
  if (!takeLock(clone, 0)) return merge(base, { state: 'busy', message: 'another update of this copy is running' });

  var r, interrupted = false;
  try {
    try { interrupted = recover(clone); }
    catch (e) { log('ERROR', 'could not clean up after an earlier update: ' + e.message); }
    // Read at the start of the sweep, which may have been minutes ago;
    // \`color\` waits for this lock, so what the registry says now is final.
    hue = hueNow(registryPath, clonesDir, clone, hue);
    r = refresh(clone, source, hue, interrupted, true);
  } finally {
    releaseLock(clone);
  }
  var after = version(clone);
  if (r === 'refreshed') return { state: 'updated', from: have, copy: after, source: want };
  if (r === 'current') return { state: 'current', copy: after, source: want };
  if (r === 'deferred') return { state: 'pending', reason: 'recovered', copy: after, source: want, since: now };
  if (r === 'pending-open') return merge(base, { state: 'pending', reason: 'open', since: now });
  if (r === 'failed') return merge(base, { state: 'failed', failedAt: now, message: lastError });
  return { state: 'unknown', copy: after, source: want, message: lastError };
}

function sweep(registryPath, clonesDir, statusPath) {
  label = 'updater';
  var dry = env('CMP_LAUNCH_DRY_RUN') === '1';
  if (!registryPath || !clonesDir || !statusPath) {
    log('ERROR', 'started without its paths; run claude-multiprofile updater on');
    return 'error: missing arguments';
  }
  var now = new Date().toISOString();
  var status = { version: 1, helper: ${HELPER_VERSION}, lastRun: now, profiles: {}, skipped: [] };
  var reg = readJson(registryPath);
  if (!reg || !(reg.profiles instanceof Array)) {
    // doctor reports a corrupt registry; a missing one just means no profiles.
    status.error = reg === null ? 'no profile list at ' + registryPath : 'the profile list at ' + registryPath + ' is not valid JSON';
    if (!dry) writeJson(statusPath, status);
    return 'error: ' + status.error;
  }
  var prev = readJson(statusPath);
  var prevProfiles = prev && prev.profiles ? prev.profiles : {};
  var lines = [];
  reg.profiles.forEach(function (p) {
    if (!p || !p.desktop || !p.desktop.claudeAppPath) return;
    // Names flow into paths. Anything the tool would not have created is
    // left alone, and never used as a key below.
    if (typeof p.name !== 'string' || !PROFILE_NAME.test(p.name)) { status.skipped.push(String(p.name)); return; }
    var r;
    try { r = sweepOne(p, clonesDir, prevProfiles[p.name], dry, now, registryPath); }
    catch (e) { r = { state: 'failed', failedAt: now, message: e.message }; log('ERROR', 'unexpected: ' + e.message); }
    label = 'updater';
    r.checkedAt = now;
    status.profiles[p.name] = r;
    lines.push(p.name + ': ' + r.state + (r.reason ? ' (' + r.reason + ')' : '') +
      (r.state === 'updated' ? ' ' + r.from + ' -> ' + r.copy : ''));
  });
  if (!dry) {
    // Another sweep (updater run beside a scheduled one) may have written
    // since this one read. Its record wins where this one only saw the copy
    // busy, and a failure it recorded keeps its time, so the retry backoff holds.
    var latest = readJson(statusPath);
    var theirs = latest && latest.lastRun !== (prev && prev.lastRun) && latest.profiles ? latest.profiles : {};
    for (var n in status.profiles) {
      if (status.profiles[n].state === 'busy' && theirs[n]) status.profiles[n] = theirs[n];
    }
    writeJson(statusPath, status);
  }
  return lines.length ? lines.join('\\n') : 'no Desktop profiles';
}

function run(argv) {
  if (argv[0] === '--sweep') return sweep(argv[1], argv[2], argv[3]);
  var clone = argv[0], source = argv[1], hue = argv[2], dataDir = argv[3];
  label = argv[4] || label;
  var openArgs = argv.slice(5);
  var dry = env('CMP_LAUNCH_DRY_RUN') === '1';

  // A copy cut off between the two moves of an update is not at its path, so
  // it has no Info.plist to contradict this; refreshLocked puts it back.
  if (!isClaude(clone)) {
    log('ERROR', clone + ' is not a copy of Claude (bundle ' + plistValue(clone, 'CFBundleIdentifier') +
      '); not opening it. Run claude-multiprofile doctor --fix');
    return dry ? 'refused: not Claude' : 'refused';
  }

  try {
    var procs = running(clone);
    if (procs.length) {
      var wrong = procs.filter(function (p) { return !onProfile(p.command, dataDir); });
      if (!wrong.length) {
        if (dry) return 'running on its profile: focus';
        open(openArgs);
        return 'focused';
      }
      var pids = wrong.map(function (p) { return p.pid; });
      log('WARN', 'open on the wrong account (pid ' + pids.join(', ') + ', not started with this profile\\'s data folder)');
      if (dry) return 'wrong account: pid ' + pids.join(', ');
      var answer = ask(
        label + ' is open on the wrong account.\\n\\n' +
        'It was started without its profile (by a Claude update, a pinned window tile, Spotlight or a Login Item), ' +
        'so it is showing your default Claude account instead.\\n\\nQuit it and reopen ' + label + ' correctly?',
        ['Leave It Open', 'Quit and Reopen'], 'Quit and Reopen');
      if (answer !== 'Quit and Reopen') {
        log('INFO', 'left the wrong-account window open, as asked');
        return 'left';
      }
      if (!quit(pids)) {
        log('WARN', 'it did not quit within 15 seconds');
        ask(label + ' did not quit. Quit it from its Claude menu, then click ' + label + ' again.', ['OK'], 'OK');
        return 'quit-timeout';
      }
      log('INFO', 'quit the wrong-account window; reopening on the profile');
    }
    var r = dry ? refresh(clone, source, hue, false, false) : refreshLocked(clone, source, hue);
    if (dry) return 'not running: ' + r;
    // Never open a path that is not there: \`open\` would fail with an
    // error that says nothing about why.
    if (r === 'missing') return 'not opened';
  } catch (e) {
    log('ERROR', 'unexpected: ' + e.message + '; opening as is');
    if (dry) return 'error: ' + e.message;
  }
  open(openArgs);
  return 'opened';
}
`;
