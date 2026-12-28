import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyColor } from "../appclone.js";
import { prepareArchive } from "./archive.js";

const signingScript = fileURLToPath(new URL("./sign.zsh", import.meta.url));
const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW" and identifier "com.anthropic.claudefordesktop"';
const run = (tool, ...args) => execFileSync("/usr/bin/" + tool, args, { encoding: "utf8", stdio: "pipe" });

export function buildApp(stage, source, id, dirs, color, identity) {
  run("ditto", source, stage);
  run("codesign", "--verify", "--deep", "--strict", "-R=" + requirement, stage);
  const contents = path.join(stage, "Contents");
  const plist = path.join(contents, "Info.plist");
  for (const resource of [plist, path.join(contents, "Resources/app.asar"),
    path.join(contents, "Frameworks/Electron Framework.framework/Electron Framework")]) {
    if (!realpathSync(resource).startsWith(realpathSync(stage) + "/")) throw new Error("External app resource");
  }
  const metadata = JSON.parse(run("plutil", "-convert", "json", "-o", "-", plist));
  const digest = prepareArchive(contents, metadata.ElectronAsarIntegrity, dirs);
  run("plutil", "-replace", "CFBundleIdentifier", "-string", id, plist);
  run("plutil", "-replace", "CFBundleDisplayName", "-string", path.basename(stage, ".app"), plist);
  if (metadata.CFBundleURLTypes) run("plutil", "-remove", "CFBundleURLTypes", plist);
  const env = { ...metadata.LSEnvironment, CLAUDE_CONFIG_DIR: dirs.configDir };
  if (dirs.ghConfigDir) env.GH_CONFIG_DIR = dirs.ghConfigDir;
  run("plutil", "-replace", "LSEnvironment", "-json", JSON.stringify(env), plist);
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Set :ElectronAsarIntegrity:Resources/app.asar:hash " + digest, plist]);
  execFileSync("/bin/zsh", ["-f", signingScript, stage, identity, path.join(path.dirname(stage), "entitlements.plist")],
    { stdio: "pipe" });
  if (color) applyColor(stage, source, color);
}
