// `claude-multiprofile updater [status|on|off|run]` - the optional background
// updater (#34). See src/updater.js for what it does and why it is built the
// way it is.
//
//   status (default)  Whether it is on, when it last ran, and where each
//                     Desktop profile's copy stands.
//   on                Install the LaunchAgent and start it. Safe to repeat.
//   off               Stop it and remove it. Profiles go back to updating
//                     when you open them, as they always have.
//   run               One check now, in the foreground, whether it is on or
//                     not.

import { getRegistry } from "../registry.js";
import { clonePathFor, cloneVersions, cloneIsRunning, compareCloneVersions } from "../appclone.js";
import { installHelper, LAUNCH_LOG } from "../launchhelper.js";
import {
  AGENT_PLIST,
  CHECK_INTERVAL_SECONDS,
  agentState,
  installAgent,
  uninstallAgent,
  runSweepNow,
  readUpdaterStatus,
  describeSweepEntry,
  relativeTime,
} from "../updater.js";
import { header, ok, warn, err, info, command, dim, tildify, isMac, fileExists } from "../util.js";

const MINUTES = Math.round(CHECK_INTERVAL_SECONDS / 60);

function desktopProfiles(reg) {
  return reg.profiles.filter((p) => p.desktop && p.desktop.claudeAppPath);
}

// Where each copy stands now, with the last sweep's outcome where that says
// more than the versions do (pending, failed).
function printProfiles(reg, status, agentOn) {
  const profiles = desktopProfiles(reg);
  if (profiles.length === 0) {
    info("No Desktop profiles yet; it has nothing to update until you add one.");
    return;
  }
  const width = Math.max(...profiles.map((p) => p.name.length));
  for (const p of profiles) {
    const entry = status && status.profiles ? status.profiles[p.name] : undefined;
    const clone = clonePathFor(p.name);
    let d;
    if (!fileExists(clone)) {
      d = describeSweepEntry(entry && entry.state !== "current" ? entry : { state: "no-copy" });
    } else {
      // Live versions first: the record can be up to one interval old.
      const v = cloneVersions(clone, p.desktop.claudeAppPath);
      const live = compareCloneVersions(v.clone, v.source);
      if (live === "current") {
        d = entry && entry.state === "updated" && entry.copy === v.clone
          ? describeSweepEntry(entry)
          : { level: "ok", text: `Claude ${v.clone}, current` };
      } else if (live === "ahead") {
        d = { level: "info", text: `Claude ${v.clone}, newer than the installed ${v.source}; left as it is` };
      } else if (live === "behind" && entry && (entry.state === "failed" || entry.state === "pending") && entry.source === v.source) {
        d = describeSweepEntry(entry);
      } else if (live === "behind") {
        d = cloneIsRunning(clone)
          ? describeSweepEntry({ state: "pending", reason: "open", copy: v.clone, source: v.source, since: new Date().toISOString() })
          : { level: "info", text: `Claude ${v.clone}; ${v.source} goes on ${agentOn ? "at the next check" : "when you next open it"}` };
      } else {
        d = describeSweepEntry({ state: "unknown", message: "could not read the versions" });
      }
    }
    const line = `${p.name.padEnd(width)}  ${d.text}`;
    if (d.level === "ok") ok(line);
    else if (d.level === "warn") warn(line);
    else info(line);
  }
}

function printStatus(reg) {
  const state = agentState({ reg });
  const status = readUpdaterStatus();
  if (!state.installed) {
    info("The background updater is off.");
    info("Each profile's copy of Claude updates when you open the profile.");
    info(`Turn it on with ${command("claude-multiprofile updater on")} to update closed profiles as soon as Claude.app does.`);
    console.log("");
  } else {
    if (!state.loaded) {
      warn(`The background updater is installed but not running.`);
      info(`  Start it with ${command("claude-multiprofile updater on")}.`);
    } else if (!state.current) {
      warn("The background updater is on, but its settings are out of date.");
      info(`  Refresh them with ${command("claude-multiprofile updater on")} (doctor --fix does too).`);
    } else {
      ok(`The background updater is on: it checks when Claude.app changes, and every ${MINUTES} minutes.`);
    }
    if (status && status.lastRun) info(`Last check: ${relativeTime(status.lastRun)}.`);
    else info("It has not run yet.");
    if (status && status.error) warn(`That check could not run: ${status.error}`);
    console.log("");
  }
  printProfiles(reg, status, state.installed);
  if (status && Array.isArray(status.skipped) && status.skipped.length > 0) {
    warn(`Left alone, as names this tool would not create: ${status.skipped.join(", ")}`);
  }
  console.log("");
  info(`Log: ${tildify(LAUNCH_LOG)}`);
}

export async function updater(args = []) {
  header("Background updater");
  if (!isMac()) {
    err("The background updater is for Claude Desktop, which needs macOS.");
    process.exit(1);
  }

  const [sub = "status", ...rest] = args;
  if (rest.length > 0) {
    err(`Unexpected argument: ${rest[0]}`);
    process.exit(1);
  }
  const reg = getRegistry();

  switch (sub) {
    case "status":
      printStatus(reg);
      return;

    case "on": {
      installAgent({ reg });
      ok("The background updater is on.");
      info(`It checks when Claude.app changes, every ${MINUTES} minutes, and at login, and`);
      info("updates every profile's copy that is behind and not open. One that is open");
      info("is updated after you quit it. Nothing about a profile changes but its copy");
      info("of Claude: not its data, sign-in, connectors, colour or launcher.");
      info(`Agent: ${dim(tildify(AGENT_PLIST))}`);
      console.log("");
      printProfiles(reg, readUpdaterStatus(), true);
      return;
    }

    case "off": {
      const had = uninstallAgent();
      if (had) ok("The background updater is off and removed.");
      else info("The background updater was not on.");
      info("Each profile's copy of Claude updates when you open the profile, as before.");
      return;
    }

    case "run": {
      // The helper is the code that runs; bring it up to date first, as
      // compileApp does before pointing a launcher at it.
      installHelper();
      info("Checking every Desktop profile now...");
      try {
        runSweepNow();
      } catch (e) {
        err(`The check did not finish: ${(e.stderr || e.message || String(e)).trim()}`);
        process.exit(1);
      }
      console.log("");
      printProfiles(reg, readUpdaterStatus(), agentState({ reg }).installed);
      return;
    }

    default:
      err(`Unknown updater command: ${sub}. Expected status, on, off or run.`);
      process.exit(1);
  }
}
