// The Dock tile that opens a profile on the wrong account.
//
// "Keep in Dock" on a running profile pins the COPY of Claude, because the
// window belongs to the copy and not to the launcher. Clicking that tile later
// starts the copy with no --user-data-dir, so it opens the default account.
// Out there, the per-profile update block (src/updates.js) does not apply
// either, since it is read from the profile's own data folder: the copy updates
// itself, loses its colour, and relaunches on the default account again.
//
// doctor only used to report such a tile. repointDockTiles makes it open the
// launcher instead, in the same position.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { configDir } from "./registry.js";

export const DOCK_BACKUP = path.join(configDir(), "dock-backup.plist");

// The Dock's plist holds binary icon blobs, so `plutil -convert json` refuses
// the whole thing. Pull the tile URLs out of the textual plist instead.
export function parseDockPaths(plistText) {
  const paths = [];
  const pattern = /"_CFURLString"\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = pattern.exec(plistText)) !== null) {
    const url = match[1];
    if (!url.startsWith("file://")) continue;
    try {
      paths.push(decodeURIComponent(url.slice("file://".length)).replace(/\/+$/, ""));
    } catch {
      // A tile with an undecodable URL tells us nothing; skip it.
    }
  }
  return paths;
}

// Paths pinned to the Dock, or null when its settings cannot be read.
export function dockPinnedPaths(domain = "com.apple.dock") {
  try {
    return parseDockPaths(
      execFileSync("defaults", ["read", domain, "persistent-apps"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 8 * 1024 * 1024,
      })
    );
  } catch {
    return null;
  }
}

// argv: <domain> then pairs of <copy> <launcher>. Every other tile is passed
// through as the object it was read as, so nothing about it changes. A new
// tile is built rather than the old one edited: the old one carries a bookmark
// to the copy, which the Dock trusts over the path.
const REPOINT_JS = `
ObjC.import('Foundation');
function run(argv) {
  var d = $.NSUserDefaults.alloc.initWithSuiteName(argv[0]);
  var tiles = d.arrayForKey('persistent-apps');
  if (tiles.isNil()) return '0';
  function pathOf(tile) {
    var s = tile.valueForKeyPath('tile-data.file-data._CFURLString');
    if (s.isNil()) return '';
    var u = $.NSURL.URLWithString(s);
    if (u.isNil() || !u.isFileURL) return '';
    return u.path.js.replace(/\\/+$/, '');
  }
  var launcherFor = {}, pinned = {}, i;
  for (i = 1; i + 1 < argv.length; i += 2) launcherFor[argv[i]] = argv[i + 1];
  for (i = 0; i < tiles.count; i++) pinned[pathOf(tiles.objectAtIndex(i))] = true;
  var out = $.NSMutableArray.array, changed = 0;
  for (i = 0; i < tiles.count; i++) {
    var tile = tiles.objectAtIndex(i);
    var launcher = launcherFor[pathOf(tile)];
    if (!launcher) { out.addObject(tile); continue; }
    changed++;
    if (pinned[launcher]) continue; // its launcher has a tile already
    pinned[launcher] = true;
    out.addObject($({
      'tile-type': 'file-tile',
      'tile-data': {
        'file-data': { '_CFURLString': $.NSURL.fileURLWithPathIsDirectory(launcher, true).absoluteString.js, '_CFURLStringType': 15 },
        'file-label': launcher.split('/').pop().replace(/\\.app$/, ''),
        'file-type': 41
      }
    }));
  }
  if (changed) { d.setObjectForKey(out, 'persistent-apps'); d.synchronize; }
  return String(changed);
}`;

// Point each tile that opens a profile's copy at that profile's launcher.
// `pairs` is [{ copy, launcher }]. Returns how many tiles changed. `domain`,
// `backup` and `restart` are for tests, which must not touch the real Dock.
export function repointDockTiles(pairs, { domain = "com.apple.dock", backup = DOCK_BACKUP, restart = true } = {}) {
  const pinned = dockPinnedPaths(domain) || [];
  const wanted = pairs.filter((p) => pinned.includes(p.copy));
  if (wanted.length === 0) return 0;

  // The whole Dock, as it was, before the first change to it.
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  execFileSync("defaults", ["export", domain, backup], { stdio: "pipe" });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dock-"));
  try {
    const file = path.join(tmp, "s.js");
    fs.writeFileSync(file, REPOINT_JS, "utf8");
    const args = wanted.flatMap((p) => [p.copy, p.launcher]);
    const n = Number(
      execFileSync("/usr/bin/osascript", ["-l", "JavaScript", file, domain, ...args], {
        encoding: "utf8",
        timeout: 30_000,
      }).trim()
    );
    const left = dockPinnedPaths(domain) || [];
    if (wanted.some((p) => left.includes(p.copy))) throw new Error("the Dock kept the old tile");
    if (restart) {
      try {
        execFileSync("/usr/bin/killall", ["Dock"], { stdio: "pipe" });
      } catch {
        // Not running; it reads the new tiles when it starts.
      }
    }
    return n;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
