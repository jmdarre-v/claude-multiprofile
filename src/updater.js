// The background updater (#34): keep every Desktop profile's copy of Claude
// current without opening each profile.
//
// Without it, a profile's copy is rebuilt by its launcher the first time the
// profile is opened after /Applications/Claude.app updates (see
// src/launchhelper.js). That is safe, but a profile you rarely open stays on
// an old Claude until you do, and the first click after an update takes a
// second longer. With it, a per-user LaunchAgent runs the same helper with
// `--sweep` whenever Claude.app changes, every 15 minutes as a fallback, and
// at login (which is also what recovers an update cut off by a restart).
//
// What it reuses rather than repeats: the sweep is the launch helper's own
// refresh and recovery, under the same per-copy lock the launcher takes, so a
// launcher click and a sweep can never work on one copy at once. What it adds:
// a copy that is open is never touched, only marked pending and picked up by
// a later sweep once it has been quit; the new copy must pass Claude's code
// signature check, so one taken while Claude was replacing itself is thrown
// away; and a failure is not retried for the same Claude version for an hour.
//
// Off by default. `claude-multiprofile updater on|off|status|run`.
//
// It is JavaScript for Automation, not Node, for the same reason as the
// launcher: launchd starts it without the shell's PATH, and a Node found
// through nvm or Homebrew today may be gone tomorrow. osascript ships with
// macOS. Nothing here talks to the network; it copies one local app onto
// another.

import fs from "node:fs";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { HOME, fileExists } from "./util.js";
import { CLONE_PARENT, cloneLockIsStale } from "./appclone.js";
import { HELPER_PATH, TOOL_DIR, installHelper } from "./launchhelper.js";
import { registryLocation } from "./registry.js";
import { findClaudeApp } from "./desktop.js";

export const AGENT_LABEL = "com.claude-multiprofile.background-updater";
export const AGENT_PLIST = path.join(HOME, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);
export const STATUS_PATH = path.join(TOOL_DIR, "updater-status.json");

// How often to look when nothing has announced a change. Also how long, at
// most, an open profile waits after it is quit. Its launcher updates it on
// the next click anyway, so this only has to be a backstop.
export const CHECK_INTERVAL_SECONDS = 15 * 60;

// launchd starts a job at most this often, however many changes it sees.
// Replacing Claude.app is a burst of file events, not one.
const THROTTLE_SECONDS = 30;

// ---- The LaunchAgent ---------------------------------------------------------

export function sweepArguments({
  helperPath = HELPER_PATH,
  registryPath = registryLocation(),
  clonesDir = CLONE_PARENT,
  statusPath = STATUS_PATH,
} = {}) {
  return ["/usr/bin/osascript", "-l", "JavaScript", helperPath, "--sweep", registryPath, clonesDir, statusPath];
}

// What to watch: each Claude.app a profile is built from, and its
// Info.plist, which is what changes version. Watching both catches the
// bundle being replaced as a whole (how Claude's updater does it) and edited
// in place. A change launchd misses is still found by the interval.
export function watchPathsFor(profiles, fallbackSource = null) {
  const sources = new Set();
  for (const p of profiles || []) {
    if (p && p.desktop && typeof p.desktop.claudeAppPath === "string" && p.desktop.claudeAppPath) {
      sources.add(p.desktop.claudeAppPath);
    }
  }
  if (sources.size === 0 && fallbackSource) sources.add(fallbackSource);
  const paths = [];
  for (const s of [...sources].sort()) paths.push(s, path.join(s, "Contents", "Info.plist"));
  return paths;
}

function xml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildAgentPlist({ programArguments, watchPaths = [], interval = CHECK_INTERVAL_SECONDS }) {
  const strings = (xs) => xs.map((x) => `\t\t<string>${xml(x)}</string>`).join("\n");
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<!-- Written by claude-multiprofile (claude-multiprofile updater on). Remove with: claude-multiprofile updater off -->`,
    `<plist version="1.0">`,
    `<dict>`,
    `\t<key>Label</key>`,
    `\t<string>${xml(AGENT_LABEL)}</string>`,
    `\t<key>ProgramArguments</key>`,
    `\t<array>`,
    strings(programArguments),
    `\t</array>`,
  ];
  if (watchPaths.length > 0) {
    lines.push(`\t<key>WatchPaths</key>`, `\t<array>`, strings(watchPaths), `\t</array>`);
  }
  lines.push(
    `\t<key>StartInterval</key>`,
    `\t<integer>${Math.floor(interval)}</integer>`,
    // At login: picks up an update that happened while logged out, and
    // recovers one a restart cut off.
    `\t<key>RunAtLoad</key>`,
    `\t<true/>`,
    `\t<key>ThrottleInterval</key>`,
    `\t<integer>${THROTTLE_SECONDS}</integer>`,
    // Never compete with what the user is doing.
    `\t<key>ProcessType</key>`,
    `\t<string>Background</string>`,
    `\t<key>LowPriorityIO</key>`,
    `\t<true/>`,
    `\t<key>Nice</key>`,
    `\t<integer>10</integer>`,
    // The helper writes its own log (launch.log) and status file; osascript's
    // stdout is only the summary `updater run` prints.
    `\t<key>StandardOutPath</key>`,
    `\t<string>/dev/null</string>`,
    `\t<key>StandardErrorPath</key>`,
    `\t<string>/dev/null</string>`,
    `</dict>`,
    `</plist>`,
    ``
  );
  return lines.join("\n");
}

// The plist this machine should have, for this registry.
export function expectedAgentPlist(reg) {
  return buildAgentPlist({
    programArguments: sweepArguments(),
    watchPaths: watchPathsFor(reg && reg.profiles, findClaudeApp()),
  });
}

// ---- launchctl ---------------------------------------------------------------
//
// Injected everywhere so tests never touch the real launchd.

function domain() {
  return `gui/${process.getuid()}`;
}

function napMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function defaultLaunchctl(args) {
  const r = spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

// launchctl bootout stops a running sweep, and one stopped between the two
// moves of a swap leaves no copy at its path until something recovers it.
// So before unloading, give any update in progress (a live, fresh lock in
// the copies folder) time to finish. Seconds in practice; bounded anyway.
export function waitForUpdatesToFinish({ clonesDir = CLONE_PARENT, timeoutMs = 60 * 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let busy = false;
    try {
      busy = fs.readdirSync(clonesDir).some(
        (n) => n.endsWith(".app.lock") && !cloneLockIsStale(path.join(clonesDir, n))
      );
    } catch {
      return true; // no copies folder, nothing updating
    }
    if (!busy) return true;
    if (Date.now() >= deadline) return false;
    Atomics.wait(nap, 0, 0, 250);
  }
}

// { installed, loaded, current }:
//   installed  the plist is on disk
//   loaded     launchd knows the job (it runs on its triggers)
//   current    the plist on disk is what this version and registry would write
export function agentState({ reg, plistPath = AGENT_PLIST, launchctl = defaultLaunchctl, expected } = {}) {
  if (!fileExists(plistPath)) return { installed: false, loaded: false, current: false };
  let text = "";
  try {
    text = fs.readFileSync(plistPath, "utf8");
  } catch {
    // Unreadable reads as not current, so --fix rewrites it.
  }
  const want = expected !== undefined ? expected : expectedAgentPlist(reg);
  const loaded = launchctl(["print", `${domain()}/${AGENT_LABEL}`]).status === 0;
  return { installed: true, loaded, current: text === want };
}

// Write the plist and (re)load it. Idempotent: running it again replaces the
// job with the current definition. Throws if launchd refuses it.
export function installAgent({
  reg,
  plistPath = AGENT_PLIST,
  launchctl = defaultLaunchctl,
  writeHelper = installHelper,
  content,
  clonesDir = CLONE_PARENT,
  sleep = napMs,
  unloadTimeoutMs = 10 * 1000,
  attempts = 5,
} = {}) {
  // The agent runs the helper file; make sure it exists and is current.
  writeHelper();
  const text = content !== undefined ? content : expectedAgentPlist(reg);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  // Written beside and renamed over, so launchd never reads half a file.
  const tmp = `${plistPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o644 });
  fs.renameSync(tmp, plistPath);

  // bootstrap refuses a job that is already loaded, so unload first. That
  // failing just means it was not loaded.
  waitForUpdatesToFinish({ clonesDir });
  const target = `${domain()}/${AGENT_LABEL}`;
  launchctl(["bootout", target]);
  // bootout can return before launchd has finished removing the job (it
  // waits for a running sweep to exit), and a bootstrap then fails with
  // "5: Input/output error". So wait until launchd no longer knows it.
  const deadline = Date.now() + unloadTimeoutMs;
  while (launchctl(["print", target]).status === 0 && Date.now() < deadline) sleep(250);
  // And retry a refusal a few times: the same delay, seen from the other side.
  let r;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) sleep(1000);
    r = launchctl(["bootstrap", domain(), plistPath]);
    if (r.status === 0) return;
  }
  throw new Error(
    `launchctl could not load ${plistPath}: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}`
  );
}

// Unload and delete. Returns whether there was anything to remove. Profiles
// keep updating the way they did before: through their launchers.
export function uninstallAgent({ plistPath = AGENT_PLIST, statusPath = STATUS_PATH, launchctl = defaultLaunchctl, clonesDir = CLONE_PARENT } = {}) {
  const had = fileExists(plistPath);
  if (had) waitForUpdatesToFinish({ clonesDir });
  launchctl(["bootout", `${domain()}/${AGENT_LABEL}`]);
  fs.rmSync(plistPath, { force: true });
  fs.rmSync(statusPath, { force: true });
  return had;
}

// One sweep now, in the foreground, through the same helper. Safe beside a
// scheduled one: each copy is locked while it is worked on.
export function runSweepNow({ args = sweepArguments(), env = process.env } = {}) {
  return execFileSync(args[0], args.slice(1), {
    encoding: "utf8",
    env,
    // A full copy and signature check per profile; generous, never hit.
    timeout: 10 * 60 * 1000,
  }).trim();
}

// ---- What happened -----------------------------------------------------------

export function readUpdaterStatus(statusPath = STATUS_PATH) {
  try {
    const s = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}

export function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "at an unknown time";
  const s = Math.round((now - t) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

// One profile's line, from the last sweep's record. Returns { level, text }
// with level ok | info | warn, so the command can pick the marker.
export function describeSweepEntry(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return { level: "info", text: "not checked yet" };
  const v = (x) => x || "?";
  switch (entry.state) {
    case "current":
      return { level: "ok", text: `Claude ${v(entry.copy)}, current` };
    case "updated":
      return { level: "ok", text: `updated from Claude ${v(entry.from)} to ${v(entry.copy)} ${relativeTime(entry.checkedAt, now)}` };
    case "pending":
      if (entry.reason === "recovered") {
        return { level: "info", text: `an earlier update was cut off and has been undone; ${v(entry.source)} goes on at the next check` };
      }
      return { level: "info", text: `open, so it stays on Claude ${v(entry.copy)} until you quit it (${v(entry.source)} is ready, since ${relativeTime(entry.since, now)})` };
    case "failed":
      return { level: "warn", text: `could not update from Claude ${v(entry.copy)} to ${v(entry.source)}: ${entry.message || "unknown error"} (${relativeTime(entry.failedAt, now)}; retried within the hour, or when you open it)` };
    case "busy":
      return { level: "info", text: "its launcher was updating it; checked again next time" };
    case "no-copy":
      return { level: "info", text: "runs the shared Claude.app, so there is nothing to update (doctor --fix gives it its own copy)" };
    case "unknown":
      return { level: "warn", text: `could not tell which Claude it is on: ${entry.message || "versions unreadable"}` };
    case "skipped":
      return { level: "warn", text: `left alone: ${entry.message || "not something this tool made"}` };
    default:
      return { level: "info", text: String(entry.state) };
  }
}
