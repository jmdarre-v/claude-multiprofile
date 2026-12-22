// Tests for the non-interactive parts of the CLI.
//
// We don't try to exercise the prompts themselves; @inquirer/prompts is
// already well tested upstream and our wizard logic is mostly orchestration.
// Here we focus on the pure functions: name sanitization, shell alias
// generation, registry round-tripping, and rc-file editing.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Some tests deliberately drive refusal paths (a corrupt settings.json, a
// symlink pointing out of the profile), and those paths warn on purpose:
// the warning is the user-facing half of the behaviour being asserted. In a
// test report the warnings read as failures, which is actively misleading
// during `npm publish`. Swallow the output, keep the assertions.
function quietly(fn) {
  const real = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = real;
  }
}

// ---------------------------------------------------------------------------
// util.js - sanitization and path helpers
// ---------------------------------------------------------------------------

import { sanitizeName, titleCase, expandHome, tildify, compareVersions } from "../src/util.js";

test("printLaunchHints: prints the lowercase command, not the uppercased path", async (t) => {
  const { printLaunchHints } = await import("../src/util.js");
  // titleCase uppercases short names, so a profile called `ipsy` displays as
  // Claude-IPSY / "Claude IPSY.app" while the command is `claude-ipsy`. This
  // hint exists so the case-sensitive thing you type is stated outright.
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  t.after(() => { console.log = orig; });

  printLaunchHints({
    name: "ipsy",
    code: { aliasName: "claude-ipsy" },
    desktop: { appPath: "/Users/x/Applications/Claude IPSY.app" },
  });
  console.log = orig;

  const out = lines.join("\n");
  assert.match(out, /claude-ipsy/, "the alias is shown verbatim");
  assert.match(out, /Claude IPSY\.app/, "the Desktop path is shown as it is on disk");
  assert.match(out, /To launch/);

  // A profile with neither half prints nothing rather than an empty header.
  const before = lines.length;
  console.log = (s) => lines.push(String(s));
  printLaunchHints({ name: "x", code: null, desktop: null });
  console.log = orig;
  assert.equal(lines.length, before, "nothing to launch means no output");
});

test("compareVersions: orders dotted versions numerically", () => {
  assert.ok(compareVersions("0.1.9", "0.1.10") < 0, "9 < 10 numerically, not lexically");
  assert.ok(compareVersions("0.1.11", "0.1.10") > 0);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.ok(compareVersions("1.0", "1.0.1") < 0, "missing parts read as zero");
});

test("sanitizeName: trims, lowercases, replaces unsafe chars with hyphens", () => {
  assert.equal(sanitizeName("  WORK  "), "work");
  assert.equal(sanitizeName("Client ACME"), "client-acme");
  assert.equal(sanitizeName("foo!!!bar"), "foo-bar");
  assert.equal(sanitizeName("--leading--"), "leading");
  assert.equal(sanitizeName("multi   spaces"), "multi-spaces");
});

test("titleCase: short tokens go uppercase, longer tokens get space-separated capitalization", () => {
  assert.equal(titleCase("work"), "WORK");
  assert.equal(titleCase("work"), "WORK");
  assert.equal(titleCase("client-acme"), "Client Acme");
  assert.equal(titleCase("personal-account"), "Personal Account");
});

test("expandHome and tildify are inverses for tilde paths", () => {
  const home = os.homedir();
  assert.equal(expandHome("~"), home);
  assert.equal(expandHome("~/foo/bar"), path.join(home, "foo/bar"));
  assert.equal(tildify(home), "~");
  assert.equal(tildify(path.join(home, "foo/bar")), "~/foo/bar");
  // Non-tilde paths pass through.
  assert.equal(expandHome("/etc/hosts"), "/etc/hosts");
  assert.equal(tildify("/etc/hosts"), "/etc/hosts");
});

// ---------------------------------------------------------------------------
// shell.js - alias line building
// ---------------------------------------------------------------------------

import { buildAliasLine } from "../src/shell.js";

test("buildAliasLine produces zsh/bash-style alias with quoted env var", () => {
  const line = buildAliasLine("zsh", "claude-work", "/Users/x/.claude-work");
  assert.equal(line, `alias claude-work='CLAUDE_CONFIG_DIR="/Users/x/.claude-work" claude'`);
});

test("buildAliasLine adds GH_CONFIG_DIR only when gh isolation is on", () => {
  const withGh = buildAliasLine(
    "zsh",
    "claude-work",
    "/Users/x/.claude-work",
    "/Users/x/.claude-work/gh"
  );
  assert.equal(
    withGh,
    `alias claude-work='CLAUDE_CONFIG_DIR="/Users/x/.claude-work" GH_CONFIG_DIR="/Users/x/.claude-work/gh" claude'`
  );

  // Omitting it must produce exactly the pre-0.1.16 line, so existing
  // profiles are untouched by the feature.
  const withoutGh = buildAliasLine("zsh", "claude-work", "/Users/x/.claude-work");
  assert.equal(
    withoutGh,
    `alias claude-work='CLAUDE_CONFIG_DIR="/Users/x/.claude-work" claude'`
  );
  assert.ok(!withoutGh.includes("GH_CONFIG_DIR"));

  // Fish takes the same treatment through its function syntax.
  const fish = buildAliasLine("fish", "claude-work", "/c", "/c/gh");
  assert.match(fish, /^function claude-work; CLAUDE_CONFIG_DIR="\/c" GH_CONFIG_DIR="\/c\/gh" claude \$argv; end$/);
});

test("canEnableGh: a complete profile can still gain gh isolation", async () => {
  const { canEnableGh } = await import("../src/commands/add.js");
  // The reported case: profile has both halves but predates gh isolation, so
  // `add` must not refuse the name outright.
  const complete = { name: "ipsy", desktop: {}, code: { configDir: "/c" } };
  assert.equal(canEnableGh(complete, true), true);
  // Already isolated: nothing left to offer.
  assert.equal(
    canEnableGh({ ...complete, code: { configDir: "/c", ghConfigDir: "/c/gh" } }, true),
    false
  );
  // No Code half, or no gh installed: not applicable.
  assert.equal(canEnableGh({ name: "x", desktop: {}, code: null }, true), false);
  assert.equal(canEnableGh(complete, false), false);
});

test("buildLaunchAppleScript: emits both env vars, each independently optional", () => {
  const APP2 = "/Applications/Claude.app";
  const both = buildLaunchAppleScript("/data", APP2, "/c", "/c/gh");
  assert.ok(both.includes("--env 'CLAUDE_CONFIG_DIR=/c'"));
  assert.ok(both.includes("--env 'GH_CONFIG_DIR=/c/gh'"));
  // Every --env has to precede --args or open passes it to the app as argv.
  assert.ok(both.lastIndexOf("--env") < both.indexOf("--args"));

  // gh omitted: unchanged from 0.1.15 output.
  const codeOnly = buildLaunchAppleScript("/data", APP2, "/c");
  assert.ok(codeOnly.includes("CLAUDE_CONFIG_DIR=/c"));
  assert.ok(!codeOnly.includes("GH_CONFIG_DIR"));

  // Neither: the original pre-0.1.12 line.
  assert.ok(!buildLaunchAppleScript("/data", APP2).includes("--env"));
});

test("ghTokenOverride: reports the variable that would defeat per-profile gh config", async () => {
  const { ghTokenOverride, defaultGhConfigDirFor } = await import("../src/code.js");
  assert.equal(ghTokenOverride({}), null);
  assert.equal(ghTokenOverride({ GH_TOKEN: "x" }), "GH_TOKEN");
  assert.equal(ghTokenOverride({ GITHUB_TOKEN: "x" }), "GITHUB_TOKEN");
  assert.equal(ghTokenOverride({ GH_ENTERPRISE_TOKEN: "x" }), "GH_ENTERPRISE_TOKEN");
  // An empty value is not an override.
  assert.equal(ghTokenOverride({ GH_TOKEN: "" }), null);
  // gh config nests inside the profile so rename/remove carry it for free.
  assert.equal(defaultGhConfigDirFor("/Users/x/.claude-work"), "/Users/x/.claude-work/gh");
});

test("buildAliasLine produces a fish function for fish", () => {
  const line = buildAliasLine("fish", "claude-work", "/home/x/.claude-work");
  assert.match(line, /^function claude-work;/);
  assert.match(line, /CLAUDE_CONFIG_DIR="\/home\/x\/\.claude-work"/);
  assert.match(line, /\$argv/);
});

// ---------------------------------------------------------------------------
// shell.js - managed-block round-tripping in a sandboxed HOME
// ---------------------------------------------------------------------------
//
// To avoid stomping on the test runner's own dotfiles, we set up a fake
// HOME under a temp directory and re-import shell.js with that HOME. We
// can't easily change HOME after util.js has captured it, so we instead
// test via the lower-level functions that operate on absolute paths.

import { readManagedAliases, writeAliases, rcPathForShell } from "../src/shell.js";

test("writeAliases creates a managed block when none exists, and replaces it on subsequent writes", async (t) => {
  // We override $HOME for this test by reaching into the rc-path resolver
  // and writing directly to the file it returns. Because rcPathForShell
  // computes its path from os.homedir() every call, setting HOME up front
  // would only work if we could reload the modules. Easier: write to a
  // manually constructed path under a tmpdir and call writeAliases with
  // a stubbed HOME.
  //
  // Since shell.js uses the captured HOME from util.js, we work around
  // this in a test-only way: write a fake .zshrc into HOME, snapshot it,
  // run our test, then restore. We use a marker so we never touch unrelated
  // content even on a developer machine.

  const rc = rcPathForShell("zsh");
  const original = fs.existsSync(rc) ? fs.readFileSync(rc, "utf8") : null;
  t.after(() => {
    if (original === null) {
      try { fs.unlinkSync(rc); } catch {}
    } else {
      fs.writeFileSync(rc, original, "utf8");
    }
  });

  // First write - block does not yet exist.
  writeAliases("zsh", [
    `alias claude-a='CLAUDE_CONFIG_DIR="$HOME/.claude-a" claude'`,
  ]);
  let aliases = readManagedAliases("zsh");
  assert.equal(aliases.length, 1);
  assert.equal(aliases[0].name, "claude-a");

  // Second write - block exists, should be replaced not duplicated.
  writeAliases("zsh", [
    `alias claude-a='CLAUDE_CONFIG_DIR="$HOME/.claude-a" claude'`,
    `alias claude-b='CLAUDE_CONFIG_DIR="$HOME/.claude-b" claude'`,
  ]);
  aliases = readManagedAliases("zsh");
  assert.equal(aliases.length, 2);
  assert.deepEqual(
    aliases.map((a) => a.name).sort(),
    ["claude-a", "claude-b"]
  );

  // The file should still contain only one start/end pair, not stacked ones.
  const content = fs.readFileSync(rc, "utf8");
  const startMatches = content.match(/# >>> claude-multiprofile >>>/g) || [];
  const endMatches = content.match(/# <<< claude-multiprofile <<</g) || [];
  assert.equal(startMatches.length, 1);
  assert.equal(endMatches.length, 1);

  // The block records when it last changed, which is what lets `status` tell
  // a terminal older than the aliases from one that is up to date.
  const { readAliasStamp } = await import("../src/shell.js");
  const afterChange = readAliasStamp("zsh");
  assert.ok(Number.isFinite(afterChange), "a changed block carries a stamp");

  // Rewriting the same aliases must not move the stamp. A fresh timestamp
  // there would claim a change that did not happen, and `status` would send
  // people to re-source a file that was already loaded.
  writeAliases("zsh", [
    `alias claude-a='CLAUDE_CONFIG_DIR="$HOME/.claude-a" claude'`,
    `alias claude-b='CLAUDE_CONFIG_DIR="$HOME/.claude-b" claude'`,
  ]);
  assert.equal(readAliasStamp("zsh"), afterChange, "a no-op write keeps the stamp");

  // A real change moves it forward.
  writeAliases("zsh", [
    `alias claude-a='CLAUDE_CONFIG_DIR="$HOME/.claude-a" claude'`,
  ]);
  assert.ok(readAliasStamp("zsh") >= afterChange, "a changed block re-stamps");
});

// ---------------------------------------------------------------------------
// permissions.js - cross-profile read protection (issue #4)
// ---------------------------------------------------------------------------
//
// This is the riskiest new code because it edits a file the user also owns
// (settings.json). The invariants that matter: we must block every sibling,
// we must never eat the user's own deny rules, and repeated runs must not
// accumulate stale rules when the profile set changes.

import { resyncDenyRules, auditDenyRules, settingsPathFor } from "../src/permissions.js";

function tmpProfile(name, root) {
  const configDir = path.join(root, `.claude-${name}`);
  fs.mkdirSync(configDir, { recursive: true });
  return {
    name,
    type: "code",
    code: { configDir, aliasName: `claude-${name}` },
    desktop: null,
  };
}

function readSettings(configDir) {
  return JSON.parse(fs.readFileSync(settingsPathFor(configDir), "utf8"));
}

test("resyncDenyRules: each profile denies reads of every sibling, using absolute // syntax", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);
  resyncDenyRules({ profiles: [a, b] });

  const denyA = readSettings(a.code.configDir).permissions.deny;
  const denyB = readSettings(b.code.configDir).permissions.deny;

  // Absolute paths in Claude Code settings require a DOUBLE leading slash;
  // a single slash would resolve relative to the settings source instead.
  assert.equal(denyA.length, 1);
  assert.match(denyA[0], /^Read\(\/\//);
  assert.ok(denyA[0].includes(".claude-beta"), "alpha must block beta");
  assert.ok(!denyA[0].includes(".claude-alpha"), "alpha must not block itself");
  assert.ok(denyB[0].includes(".claude-alpha"), "beta must block alpha");

  fs.rmSync(root, { recursive: true, force: true });
});

test("resyncDenyRules: preserves user-authored deny rules", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);

  // User already had their own rule plus unrelated settings.
  fs.writeFileSync(
    settingsPathFor(a.code.configDir),
    JSON.stringify({ model: "opus", permissions: { deny: ["Read(//etc/secrets/**)"] } }),
    "utf8"
  );

  resyncDenyRules({ profiles: [a, b] });
  const s = readSettings(a.code.configDir);

  assert.ok(s.permissions.deny.includes("Read(//etc/secrets/**)"), "user rule survives");
  assert.equal(s.model, "opus", "unrelated settings survive");
  assert.ok(s.permissions.deny.some((r) => r.includes(".claude-beta")), "managed rule added");

  fs.rmSync(root, { recursive: true, force: true });
});

test("resyncDenyRules: readProtection false strips our rules, keeps the user's, and stays off", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);
  fs.writeFileSync(
    settingsPathFor(a.code.configDir),
    JSON.stringify({ permissions: { deny: ["Read(//etc/secrets/**)"] } }),
    "utf8"
  );
  resyncDenyRules({ profiles: [a, b] });

  const off = { readProtection: false, profiles: [a, b] };
  quietly(() => resyncDenyRules(off));
  resyncDenyRules(off);

  const s = readSettings(a.code.configDir);
  assert.deepEqual(s.permissions.deny, ["Read(//etc/secrets/**)"]);
  assert.equal(s.claudeMultiprofileManagedDeny, undefined);
  assert.deepEqual(readSettings(b.code.configDir).permissions.deny, []);
  assert.deepEqual(auditDenyRules(off), [], "doctor must not report the absent rules as drift");

  fs.rmSync(root, { recursive: true, force: true });
});

test("resyncDenyRules: drops stale rules when a profile goes away, and is idempotent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);
  const c = tmpProfile("gamma", root);

  resyncDenyRules({ profiles: [a, b, c] });
  assert.equal(readSettings(a.code.configDir).permissions.deny.length, 2);

  // Running again with the same set must not duplicate anything.
  resyncDenyRules({ profiles: [a, b, c] });
  assert.equal(readSettings(a.code.configDir).permissions.deny.length, 2);

  // gamma removed -> alpha should no longer reference it.
  resyncDenyRules({ profiles: [a, b] });
  const deny = readSettings(a.code.configDir).permissions.deny;
  assert.equal(deny.length, 1);
  assert.ok(!deny.some((r) => r.includes(".claude-gamma")), "stale rule removed");

  fs.rmSync(root, { recursive: true, force: true });
});

test("resyncDenyRules: never overwrites a malformed settings.json", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);

  // A trailing comma: real content, invalid JSON. One resync treating this
  // as empty would replace the user's whole file with just our rules.
  const broken = `{ "model": "opus", }`;
  fs.writeFileSync(settingsPathFor(a.code.configDir), broken, "utf8");

  const results = quietly(() => resyncDenyRules({ profiles: [a, b] }));

  const after = fs.readFileSync(settingsPathFor(a.code.configDir), "utf8");
  assert.equal(after, broken, "malformed file must be byte-identical");
  assert.ok(
    results.some((r) => r.name === "alpha" && r.skipped === "malformed"),
    "skip is reported"
  );
  // The healthy sibling still gets its rules.
  assert.ok(
    readSettings(b.code.configDir).permissions.deny.some((r) => r.includes(".claude-alpha"))
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("resyncDenyRules: refuses to write through a settings.json symlink", async () => {
  const { stripManagedDenyRules } = await import("../src/permissions.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);

  // Simulate a user sharing config: the profile's settings.json is a link to
  // a file outside the profile. Writing through it would put alpha's
  // per-profile deny rules into shared config that beta also reads.
  const shared = path.join(root, "shared-settings.json");
  fs.writeFileSync(shared, JSON.stringify({ model: "opus" }), "utf8");
  fs.symlinkSync(shared, settingsPathFor(a.code.configDir));

  const results = quietly(() => resyncDenyRules({ profiles: [a, b] }));

  assert.deepEqual(
    JSON.parse(fs.readFileSync(shared, "utf8")),
    { model: "opus" },
    "shared target must not be mutated"
  );
  assert.ok(
    fs.lstatSync(settingsPathFor(a.code.configDir)).isSymbolicLink(),
    "the link itself is left alone"
  );
  assert.ok(results.some((r) => r.name === "alpha" && r.skipped === "symlink"));
  // The healthy sibling is unaffected.
  assert.ok(
    readSettings(b.code.configDir).permissions.deny.some((r) => r.includes(".claude-alpha"))
  );

  // stripManagedDenyRules honours the same boundary.
  assert.equal(quietly(() => stripManagedDenyRules(a)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(shared, "utf8")), { model: "opus" });

  fs.rmSync(root, { recursive: true, force: true });
});

test("settingsWriteSafety: a symlink that stays inside the profile is allowed", async () => {
  const { settingsWriteSafety } = await import("../src/permissions.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const p = tmpProfile("alpha", root);
  const dir = p.code.configDir;

  // No file yet: safe to create.
  assert.equal(settingsWriteSafety(dir).safe, true);

  // A link pointing elsewhere inside the same profile dir is harmless.
  const inner = path.join(dir, "real-settings.json");
  fs.writeFileSync(inner, "{}", "utf8");
  fs.symlinkSync(inner, settingsPathFor(dir));
  assert.equal(settingsWriteSafety(dir).safe, true, "internal link is fine");

  // Repoint it outside the profile: now it's refused.
  fs.rmSync(settingsPathFor(dir));
  const outside = path.join(root, "elsewhere.json");
  fs.writeFileSync(outside, "{}", "utf8");
  fs.symlinkSync(outside, settingsPathFor(dir));
  const verdict = settingsWriteSafety(dir);
  assert.equal(verdict.safe, false);
  assert.equal(verdict.reason, "symlink");

  // A broken link is refused too, rather than silently creating the target.
  fs.rmSync(settingsPathFor(dir));
  fs.symlinkSync(path.join(root, "does-not-exist.json"), settingsPathFor(dir));
  assert.equal(settingsWriteSafety(dir).reason, "broken-symlink");

  fs.rmSync(root, { recursive: true, force: true });
});

test("stripManagedDenyRules: removes our rules and marker, keeps the user's", async () => {
  const { stripManagedDenyRules } = await import("../src/permissions.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);

  // Seed managed rules, plus a user-authored rule on top.
  resyncDenyRules({ profiles: [a, b] });
  const p = settingsPathFor(a.code.configDir);
  const s = JSON.parse(fs.readFileSync(p, "utf8"));
  s.permissions.deny.push("Read(//etc/secrets/**)");
  fs.writeFileSync(p, JSON.stringify(s), "utf8");

  assert.equal(stripManagedDenyRules(a), true);
  const after = JSON.parse(fs.readFileSync(p, "utf8"));
  assert.deepEqual(after.permissions.deny, ["Read(//etc/secrets/**)"], "only user rule remains");
  assert.ok(!("claudeMultiprofileManagedDeny" in after), "marker removed");

  // Second strip is a no-op.
  assert.equal(stripManagedDenyRules(a), false);

  fs.rmSync(root, { recursive: true, force: true });
});

test("auditDenyRules: reports drift when a managed rule is missing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-perm-"));
  const a = tmpProfile("alpha", root);
  const b = tmpProfile("beta", root);
  const reg = { profiles: [a, b] };

  // Nothing written yet -> alpha is missing its rule.
  let findings = auditDenyRules(reg);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].missing.length, 1);

  resyncDenyRules(reg);
  findings = auditDenyRules(reg);
  assert.ok(findings.every((f) => f.missing.length === 0), "no drift after resync");

  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// registry.js - corruption guard, backup, replaceProfile
// ---------------------------------------------------------------------------
//
// registry.js captures XDG_CONFIG_HOME at first import, so we sandbox it
// HERE, in module scope, before any test dynamically imports the module.
// None of this file's static imports pull registry.js in (permissions.js
// deliberately takes the registry as an argument), so the first load happens
// inside a test, after this line has run.

const REGISTRY_SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-reg-"));
process.env.XDG_CONFIG_HOME = REGISTRY_SANDBOX;

const registryFile = () =>
  path.join(REGISTRY_SANDBOX, "claude-multiprofile", "profiles.json");

test("registry: corrupt file reads as empty but refuses to be overwritten", async () => {
  const reg = await import("../src/registry.js");

  // Sanity: the sandbox took.
  assert.equal(reg.registryLocation(), registryFile());

  fs.mkdirSync(path.dirname(registryFile()), { recursive: true });
  fs.writeFileSync(registryFile(), "{ this is not json", "utf8");

  assert.equal(reg.registryHealth().state, "corrupt");
  assert.equal(reg.getRegistry().profiles.length, 0, "read-only callers see empty");

  // Any mutation must throw, not clobber.
  assert.throws(
    () => reg.addToRegistry({ name: "x", type: "code", code: null, desktop: null }),
    /not valid JSON/
  );
  assert.equal(
    fs.readFileSync(registryFile(), "utf8"),
    "{ this is not json",
    "corrupt file untouched"
  );

  fs.rmSync(registryFile());
});

test("registry: writes back up the previous good file, replaceProfile swaps in place", async () => {
  const reg = await import("../src/registry.js");

  const mk = (name) => ({ name, type: "code", code: { configDir: `/tmp/${name}` }, desktop: null });
  reg.addToRegistry(mk("one"));
  reg.addToRegistry(mk("two")); // second write: backs up the first
  const bak = registryFile() + ".bak";
  assert.ok(fs.existsSync(bak), ".bak created on rewrite");
  assert.equal(JSON.parse(fs.readFileSync(bak, "utf8")).profiles.length, 1);

  // replaceProfile keeps position and count.
  reg.replaceProfile("one", mk("renamed"));
  const profiles = reg.getRegistry().profiles;
  assert.deepEqual(profiles.map((p) => p.name), ["renamed", "two"]);

  fs.rmSync(path.dirname(registryFile()), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// rename.js - path planning
// ---------------------------------------------------------------------------

test("planRenamePaths: default-located paths move, custom paths stay", async () => {
  const { planRenamePaths } = await import("../src/commands/rename.js");
  const { defaultConfigDirFor, defaultAliasNameFor } = await import("../src/code.js");
  const { defaultDataDirFor, defaultAppPathFor } = await import("../src/desktop.js");

  // Everything at defaults: all four artifacts are planned for a move.
  const allDefault = {
    name: "old",
    code: { configDir: defaultConfigDirFor("old"), aliasName: defaultAliasNameFor("old") },
    desktop: { dataDir: defaultDataDirFor("old"), appPath: defaultAppPathFor("old") },
  };
  const moved = planRenamePaths(allDefault, "old", "new");
  assert.equal(moved.plan.length, 4);
  assert.equal(moved.newCode.configDir, defaultConfigDirFor("new"));
  assert.equal(moved.newCode.aliasName, defaultAliasNameFor("new"));
  assert.equal(moved.newDesktop.dataDir, defaultDataDirFor("new"));
  assert.equal(moved.newDesktop.appPath, defaultAppPathFor("new"));

  // Custom paths: nothing moves except nothing at all.
  const allCustom = {
    name: "old",
    code: { configDir: "/opt/claude/work", aliasName: "cw" },
    desktop: { dataDir: "/Volumes/X/claude", appPath: "/Volumes/X/Claude W.app" },
  };
  const kept = planRenamePaths(allCustom, "old", "new");
  assert.equal(kept.plan.length, 0);
  assert.equal(kept.newCode.configDir, "/opt/claude/work");
  assert.equal(kept.newDesktop.appPath, "/Volumes/X/Claude W.app");
});

// ---------------------------------------------------------------------------
// desktop.js - reading CLAUDE_CONFIG_DIR back out of a compiled launcher
// ---------------------------------------------------------------------------
//
// doctor uses this to find launchers built before v0.1.12, which do not export
// CLAUDE_CONFIG_DIR and so leak Desktop-spawned Claude Code sessions into the
// shared ~/.claude. We compile real bundles here rather than stub the parser,
// because the round trip through osacompile/osadecompile is the part that can
// actually break.

test("launcherCodeConfigDir: reads the env back out of a real compiled launcher", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { compileApp, launcherCodeConfigDir } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const claudeApp = "/Applications/Claude.app"; // path is only embedded, not resolved
  const dataDir = path.join(root, "data");

  // Pre-v0.1.12 shape: no Code target, so no --env at all.
  const noEnv = path.join(root, "NoEnv.app");
  compileApp({ name: "noenv", dataDir, appPath: noEnv, claudeAppPath: claudeApp });
  assert.equal(launcherCodeConfigDir(noEnv), null, "no --env reads as null");

  // Current shape: the config dir round-trips exactly.
  const withEnv = path.join(root, "WithEnv.app");
  const cfg = path.join(root, ".claude-work");
  compileApp({
    name: "withenv",
    dataDir,
    appPath: withEnv,
    claudeAppPath: claudeApp,
    codeConfigDir: cfg,
  });
  assert.equal(launcherCodeConfigDir(withEnv), cfg, "config dir round-trips");

  // An apostrophe in the path is shell-escaped on the way in and must come
  // back out unescaped, not mangled.
  const quoted = path.join(root, "Quoted.app");
  const oddCfg = path.join(root, "o'brien-config");
  compileApp({
    name: "quoted",
    dataDir,
    appPath: quoted,
    claudeAppPath: claudeApp,
    codeConfigDir: oddCfg,
  });
  assert.equal(launcherCodeConfigDir(quoted), oddCfg, "apostrophe survives the round trip");

  // Not a bundle at all.
  assert.equal(launcherCodeConfigDir(path.join(root, "missing.app")), undefined);
});

// ---------------------------------------------------------------------------
// add.js - completing a half-built profile
// ---------------------------------------------------------------------------
//
// The case: a Desktop-only profile created before the user cared about Claude
// Code. `add` used to refuse the name outright, leaving no way to finish the
// profile. Now an existing name is only an error when there is genuinely
// nothing left to add.

test("missingTargets: an existing name is only taken when nothing is left to add", async () => {
  const { missingTargets } = await import("../src/commands/add.js");
  const desktopOnly = { name: "ipsy", desktop: {}, code: null };
  const codeOnly = { name: "work", desktop: null, code: {} };
  const both = { name: "full", desktop: {}, code: {} };

  // The reported case: Desktop profile exists, user asks for Code.
  assert.deepEqual(
    missingTargets(desktopOnly, { wantsDesktop: false, wantsCode: true }),
    ["code"]
  );
  // Asking for both should link only the half that is missing.
  assert.deepEqual(
    missingTargets(desktopOnly, { wantsDesktop: true, wantsCode: true }),
    ["code"]
  );
  assert.deepEqual(
    missingTargets(codeOnly, { wantsDesktop: true, wantsCode: true }),
    ["desktop"]
  );
  // Nothing missing means the name really is taken.
  assert.deepEqual(missingTargets(both, { wantsDesktop: true, wantsCode: true }), []);
  assert.deepEqual(
    missingTargets(desktopOnly, { wantsDesktop: true, wantsCode: false }),
    [],
    "asking only for the half it already has is a genuine collision"
  );
});

// ---------------------------------------------------------------------------
// doctor.js - resolving a package's declared executables
// ---------------------------------------------------------------------------
//
// A present package.json is not proof the command works. Claude Code 2.1.240
// shipped a case where the manifest was perfect, the native binary was
// downloaded, and `bin/claude.exe` was still the "not installed" stub at mode
// 644, so `claude` failed with `permission denied` while every structural
// check passed.

test("parseReportedVersion: pulls the version out of decorated --version output", async () => {
  const { parseReportedVersion } = await import("../src/commands/doctor.js");
  // The real case: the command reports a build that does not match its package.
  assert.equal(parseReportedVersion("2.1.126 (Claude Code)"), "2.1.126");
  assert.equal(parseReportedVersion("v1.2.3"), "1.2.3");
  assert.equal(parseReportedVersion("0.1.19\n"), "0.1.19");
  assert.equal(parseReportedVersion("tool version 10.20.30 (build abc)"), "10.20.30");
  // Two-part versions still count.
  assert.equal(parseReportedVersion("1.2"), "1.2");
  // Nothing version-shaped is a normal outcome, not an error.
  assert.equal(parseReportedVersion("no version here"), null);
  assert.equal(parseReportedVersion(""), null);
  assert.equal(parseReportedVersion(null), null);
});

test("binTargetsFor: handles both npm bin shapes and ignores junk", async () => {
  const { binTargetsFor } = await import("../src/commands/doctor.js");

  // Map form, which is what Claude Code uses.
  assert.deepEqual(
    binTargetsFor("/pkg/claude-code", { name: "@anthropic-ai/claude-code", bin: { claude: "bin/claude.exe" } }),
    { claude: "/pkg/claude-code/bin/claude.exe" }
  );

  // String form: one command, named after the package.
  assert.deepEqual(
    binTargetsFor("/pkg/thing", { name: "thing", bin: "cli.js" }),
    { thing: "/pkg/thing/cli.js" }
  );

  // String form with no name falls back to the directory name.
  assert.deepEqual(binTargetsFor("/pkg/fallback", { bin: "run.js" }), {
    fallback: "/pkg/fallback/run.js",
  });

  // No bin, or shapes npm would never produce, yield nothing rather than
  // throwing partway through a health check.
  assert.deepEqual(binTargetsFor("/pkg/x", {}), {});
  assert.deepEqual(binTargetsFor("/pkg/x", { bin: null }), {});
  assert.deepEqual(binTargetsFor("/pkg/x", { bin: ["a"] }), {});
  assert.deepEqual(binTargetsFor("/pkg/x", { bin: { a: "" } }), {});
});

// ---------------------------------------------------------------------------
// desktop.js - rebuilding a launcher without breaking its Dock pin
// ---------------------------------------------------------------------------
//
// The Dock remembers a pinned app by where it lives. Deleting the bundle and
// writing a new one in its place invalidates that, so a pinned profile icon
// went stale every time `rename`, `doctor --fix`, or a link flow rebuilt the
// launcher. Rebuilds now swap only the compiled script inside the existing
// bundle.

test("compileApp: rebuilding keeps the same bundle, so a Dock pin survives", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const d = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-inplace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "L.app");

  d.compileApp({ name: "t", dataDir: "/data/one", appPath: app, claudeAppPath: "/Applications/Claude.app" });
  const first = fs.statSync(app).ino;
  assert.equal(d.getBundleId(app), "com.claude-multiprofile.t");
  // osacompile ships a stock asset catalog that macOS prefers over
  // CFBundleIconFile, so the Claude icon we copy in would never reach the
  // Dock. compileApp removes it; leaving it is what caused a blank tile.
  assert.equal(d.hasAssetCatalog(app), false, "stock icon catalog removed");
  // LSUIElement must NOT be set: marking the launcher a background agent
  // stops macOS keeping it pinned in the Dock (the v0.1.22 regression).
  assert.notEqual(d.isUiElement(app), true, "launcher stays a normal app");

  // Drop a marker inside the bundle: if the rebuild recreated it wholesale,
  // this disappears, which is exactly what breaks the pin.
  const marker = path.join(app, "Contents", "pin-marker");
  fs.writeFileSync(marker, "x", "utf8");

  d.compileApp({
    name: "t",
    dataDir: "/data/two",
    appPath: app,
    claudeAppPath: "/Applications/Claude.app",
    codeConfigDir: "/cfg",
  });

  assert.equal(fs.statSync(app).ino, first, "same bundle, so the pin still resolves");
  assert.ok(fs.existsSync(marker), "bundle contents were updated, not replaced");
  // And the rebuild really did take effect.
  assert.ok(d.readLauncherScript(app).includes("/data/two"));
  assert.equal(d.launcherCodeConfigDir(app), "/cfg");
});

test("buildLaunchAppleScript: -n only when the bundle is shared", async () => {
  const d = await import("../src/desktop.js");
  // Shared /Applications/Claude.app: without -n, macOS routes the request to
  // whatever Claude is already running and drops --user-data-dir, silently
  // opening the wrong profile. -n is mandatory there.
  const shared = d.buildLaunchAppleScript("/data", "/Applications/Claude.app");
  assert.match(shared, / -n -a /);

  // A per-profile clone is unambiguous, so `open -a` focuses the profile's
  // existing window instead of stacking another copy on every Dock click.
  const dedicated = d.buildLaunchAppleScript("/data", "/clones/C.app", null, null, true);
  assert.ok(!/ -n /.test(dedicated), "no -n when the bundle belongs to one profile");
  assert.match(dedicated, /open -a '\/clones\/C\.app'/);

  // The env vars ride along either way.
  const both = d.buildLaunchAppleScript("/data", "/clones/C.app", "/cfg", "/cfg/gh", true);
  assert.ok(both.includes("CLAUDE_CONFIG_DIR=/cfg"));
  assert.ok(both.includes("GH_CONFIG_DIR=/cfg/gh"));
  assert.ok(both.lastIndexOf("--env") < both.indexOf("--args"));
});

test("ensureColoredClone accepts no colour, so every profile gets a bundle", async () => {
  const c = await import("../src/appclone.js");
  // A dedicated bundle is what allows dropping -n; the tint is optional on
  // top of it. Only a bogus colour should be rejected.
  assert.throws(
    () => c.ensureColoredClone({ name: "x", claudeAppPath: "/nope.app", color: "mauve" }),
    /Unknown colour/
  );
  // null/undefined get past the colour check and fail later on the missing
  // Claude.app, which proves they are not rejected as colours.
  assert.throws(
    () => c.ensureColoredClone({ name: "x", claudeAppPath: "/nope.app", color: null }),
    /not found/
  );
});

test("setUiElement / isUiElement round-trip (used to undo the v0.1.22 flag)", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("PlistBuddy is macOS only");
    return;
  }
  const d = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-uie-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "L.app");
  d.compileApp({ name: "u", dataDir: "/d", appPath: app, claudeAppPath: "/Applications/Claude.app" });

  // Kept so `repair` and `doctor --fix` can clear the flag on launchers built
  // by v0.1.22, which set it and thereby broke Dock pinning.
  assert.equal(d.setUiElement(app, true), true);
  assert.equal(d.isUiElement(app), true);
  assert.equal(d.setUiElement(app, false), true);
  assert.equal(d.isUiElement(app), false);

  // Not a bundle at all: report rather than throw mid-health-check.
  assert.equal(d.isUiElement(path.join(root, "nope.app")), null);
  assert.equal(d.setUiElement(path.join(root, "nope.app"), true), false);
});

// ---------------------------------------------------------------------------
// desktop.js - which account a Desktop profile is signed in as
// ---------------------------------------------------------------------------
//
// Reported 2026-09-18: after a Claude Desktop update, two profiles opened as
// the SAME account. Every structural check passed (separate data dirs, working
// launchers, correct LaunchServices resolution) because nothing structural was
// wrong: a claude:// sign-in callback had been routed to the wrong running
// instance, putting the token in the wrong data folder. The only visible
// signal is two data directories recording the same account.

test("desktopAccountUuid: reads the account, and treats absent state as null", async (t) => {
  const d = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-acct-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mk = (name, body) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (body !== undefined) fs.writeFileSync(path.join(dir, "config.json"), body, "utf8");
    return dir;
  };

  const signedIn = mk("a", JSON.stringify({ lastKnownAccountUuid: "uuid-1", darkMode: true }));
  assert.equal(d.desktopAccountUuid(signedIn), "uuid-1");

  // The collision the check exists to catch: two dirs, one account.
  const other = mk("b", JSON.stringify({ lastKnownAccountUuid: "uuid-1" }));
  assert.equal(d.desktopAccountUuid(other), d.desktopAccountUuid(signedIn));

  // Ordinary states that must not be reported as faults.
  assert.equal(d.desktopAccountUuid(mk("never", JSON.stringify({ darkMode: true }))), null);
  assert.equal(d.desktopAccountUuid(mk("nofile")), null, "no config.json yet");
  assert.equal(d.desktopAccountUuid(mk("broken", "{ not json")), null);
  assert.equal(d.desktopAccountUuid(path.join(root, "missing")), null);
  // An empty string is not an account.
  assert.equal(d.desktopAccountUuid(mk("empty", JSON.stringify({ lastKnownAccountUuid: "" }))), null);
});

// ---------------------------------------------------------------------------
// appclone.js - per-profile coloured Claude clones (issue #2)
// ---------------------------------------------------------------------------

test("appclone: colour table and clone paths", async () => {
  const c = await import("../src/appclone.js");
  assert.ok(c.isColor("teal"));
  assert.ok(!c.isColor("mauve"));
  assert.ok(!c.isColor(null));
  // Every colour is a hue rotation in degrees, so they must be numeric and
  // inside one turn or CIHueAdjust gets a meaningless angle.
  for (const [name, deg] of Object.entries(c.COLORS)) {
    assert.equal(typeof deg, "number", `${name} must be numeric`);
    assert.ok(deg >= 0 && deg < 360, `${name} must be a valid hue`);
  }
  // Clones live outside ~/Applications so they do not clutter the app list;
  // the launcher is the thing meant to be visible.
  assert.match(c.clonePathFor("work"), /claude-multiprofile\/apps\/Claude work\.app$/);
  assert.ok(!c.clonePathFor("work").includes("/Applications/Claude.app"));
});

test("appclone: a missing clone counts as stale, so it gets rebuilt", async (t) => {
  const c = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-clone-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const absent = path.join(root, "Nope.app");
  assert.equal(c.cloneIsStale(absent, "/Applications/Claude.app"), true);

  // Two bundles with no readable version: we cannot tell, so leave it alone
  // rather than re-cloning 800MB on every doctor run.
  const a = path.join(root, "A.app");
  const b = path.join(root, "B.app");
  fs.mkdirSync(path.join(a, "Contents"), { recursive: true });
  fs.mkdirSync(path.join(b, "Contents"), { recursive: true });
  assert.equal(c.cloneIsStale(a, b), false, "unknown versions must not force a rebuild");
});

// ---------------------------------------------------------------------------
// claudebin.js - which output parsing
// ---------------------------------------------------------------------------

import { parseWhichOutput } from "../src/claudebin.js";

test("parseWhichOutput: preserves order, drops duplicates and blanks", () => {
  const out = "/a/claude\n/b/claude\n/a/claude\n\n  \n/c/claude\n";
  assert.deepEqual(parseWhichOutput(out), ["/a/claude", "/b/claude", "/c/claude"]);
  assert.deepEqual(parseWhichOutput(""), []);
});

// ---------------------------------------------------------------------------
// shell.js - empty managed block removal
// ---------------------------------------------------------------------------

test("writeAliases with an empty list removes the managed block entirely", async (t) => {
  const rc = rcPathForShell("zsh");
  const original = fs.existsSync(rc) ? fs.readFileSync(rc, "utf8") : null;
  t.after(() => {
    if (original === null) {
      try { fs.unlinkSync(rc); } catch {}
    } else {
      fs.writeFileSync(rc, original, "utf8");
    }
  });

  writeAliases("zsh", [`alias claude-x='CLAUDE_CONFIG_DIR="$HOME/.claude-x" claude'`]);
  assert.equal(readManagedAliases("zsh").length, 1);

  // Removing the last alias should take the whole block, markers included.
  writeAliases("zsh", []);
  const content = fs.readFileSync(rc, "utf8");
  assert.ok(!content.includes("# >>> claude-multiprofile >>>"), "start marker gone");
  assert.ok(!content.includes("# <<< claude-multiprofile <<<"), "end marker gone");
  assert.equal(readManagedAliases("zsh").length, 0);
});

// ---------------------------------------------------------------------------
// desktop.js - launcher AppleScript, including CLAUDE_CONFIG_DIR injection
// ---------------------------------------------------------------------------

import { buildLaunchAppleScript } from "../src/desktop.js";

const APP = "/Applications/Claude.app";
const DIR = "/Users/x/Library/Application Support/Claude-WORK";

test("buildLaunchAppleScript: without a code config dir, no --env is emitted (upstream behaviour)", () => {
  const s = buildLaunchAppleScript(DIR, APP);
  assert.ok(s.includes("open -n -a '/Applications/Claude.app'"));
  assert.ok(s.includes(`--user-data-dir='${DIR}'`));
  assert.ok(!s.includes("--env"), "no --env when the profile has no Code target");
});

test("buildLaunchAppleScript: with a code config dir, --env precedes --args", () => {
  const s = buildLaunchAppleScript(DIR, APP, "/Users/x/.claude-work");
  assert.ok(s.includes("--env 'CLAUDE_CONFIG_DIR=/Users/x/.claude-work'"));
  // `open` requires --env BEFORE --args; everything after --args goes to argv.
  assert.ok(
    s.indexOf("--env") < s.indexOf("--args"),
    "--env must come before --args or open passes it to the app as an argument"
  );
});

test("buildLaunchAppleScript: single quotes in the config dir are escaped for both layers", () => {
  const s = buildLaunchAppleScript(DIR, APP, "/Users/o'brien/.claude-work");
  // The path crosses two quoting layers: POSIX shell single quotes, and the
  // AppleScript string literal wrapping the whole command. The shell escape
  // is '\'' , and its backslash must itself be doubled for AppleScript or
  // osacompile rejects \' as an unknown escape. So the source carries '\\'' .
  // (The end-to-end proof that this compiles and reads back is the
  // launcherCodeConfigDir round-trip test above.)
  assert.ok(s.includes("'\\\\''"), "apostrophe is escaped for the shell AND for AppleScript");
  assert.ok(!/[^\\]\\'/.test(s), "no bare \\' , which osacompile rejects");
});

test("buildLaunchAppleScript: an empty code config dir is treated as absent", () => {
  assert.ok(!buildLaunchAppleScript(DIR, APP, "").includes("--env"));
  assert.ok(!buildLaunchAppleScript(DIR, APP, undefined).includes("--env"));
});

// ---------------------------------------------------------------------------
// doctor.js - detecting a Claude copy started outside its launcher
// ---------------------------------------------------------------------------

const COPY = "/Users/x/Library/Application Support/claude-multiprofile/apps/Claude work.app";

test("parseRunningCopies: finds a copy started without --user-data-dir", async () => {
  const { parseRunningCopies } = await import("../src/commands/doctor.js");

  // This is the silent failure: the copy is running, but with no profile
  // argument it falls back to the shared default data dir.
  const ps = [
    `  501 ${COPY}/Contents/MacOS/Claude`,
    "  502 /Applications/Firefox.app/Contents/MacOS/firefox",
  ].join("\n");

  const found = parseRunningCopies(ps, COPY);
  assert.equal(found.length, 1);
  assert.equal(found[0].pid, "501");
  assert.ok(!found[0].command.includes("--user-data-dir="));
});

test("parseRunningCopies: keeps the argument so a healthy launch can be told apart", async () => {
  const { parseRunningCopies } = await import("../src/commands/doctor.js");

  const ps = `  501 ${COPY}/Contents/MacOS/Claude --user-data-dir=/Users/x/Library/Application Support/Claude-WORK`;
  const found = parseRunningCopies(ps, COPY);

  assert.equal(found.length, 1);
  assert.ok(found[0].command.includes("--user-data-dir="));
});

test("parseRunningCopies: ignores helper processes", async () => {
  const { parseRunningCopies } = await import("../src/commands/doctor.js");

  // Helpers inherit the parent's profile and never carry the argument
  // themselves, so counting them would report a false failure.
  const ps = [
    `  503 ${COPY}/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)`,
    `  504 ${COPY}/Contents/Frameworks/Claude Helper (GPU).app/Contents/MacOS/Claude Helper (GPU)`,
  ].join("\n");

  assert.deepEqual(parseRunningCopies(ps, COPY), []);
});

test("clonesToVersionCheck: an uncoloured profile's clone is checked too", async () => {
  const { clonesToVersionCheck } = await import("../src/commands/doctor.js");
  const { clonePathFor } = await import("../src/appclone.js");

  const desktop = (color) => ({ claudeAppPath: "/Applications/Claude.app", color });
  const profiles = [
    { name: "work", desktop: desktop(null) },
    { name: "personal", desktop: desktop("green") },
    { name: "legacy", desktop: desktop("blue") },
    { name: "codeonly", code: { configDir: "/x" } },
  ];
  const onDisk = new Set(["work", "personal", "codeonly"].map(clonePathFor));

  const names = clonesToVersionCheck(profiles, (p) => onDisk.has(p)).map((p) => p.name);
  assert.deepEqual(names, ["work", "personal"]);
});

test("parseRunningCopies: does not match a different profile's copy", async () => {
  const { parseRunningCopies } = await import("../src/commands/doctor.js");

  const other = COPY.replace("Claude work.app", "Claude personal.app");
  assert.deepEqual(parseRunningCopies(`  501 ${other}/Contents/MacOS/Claude`, COPY), []);
});

test("parseDockPaths: decodes tile URLs and drops the trailing slash", async () => {
  const { parseDockPaths } = await import("../src/commands/doctor.js");

  // Dock tiles are percent-encoded file URLs with a trailing slash; profile
  // copies always contain a space, so decoding is what makes them comparable.
  const plist = `
    { "_CFURLString" = "file:///Applications/Claude.app/"; }
    { "_CFURLString" = "file:///Users/x/Library/Application%20Support/claude-multiprofile/apps/Claude%20work.app/"; }
  `;

  assert.deepEqual(parseDockPaths(plist), [
    "/Applications/Claude.app",
    "/Users/x/Library/Application Support/claude-multiprofile/apps/Claude work.app",
  ]);
});

test("parseDockPaths: skips tiles that are not file URLs", async () => {
  const { parseDockPaths } = await import("../src/commands/doctor.js");

  const plist = `{ "_CFURLString" = "x-apple-taskbar:custom"; } { "_CFURLString" = "file:///Applications/Claude.app/"; }`;
  assert.deepEqual(parseDockPaths(plist), ["/Applications/Claude.app"]);
});

test("parseRunningCopies: still reports a profile whose own name contains 'Helper'", async () => {
  const { parseRunningCopies } = await import("../src/commands/doctor.js");

  // Excluding helpers by name as well as by path would swallow this profile,
  // and a profile the check stays silent about is the failure it exists to
  // catch: doctor would print "all started through their launcher" while this
  // one sits on the shared default account.
  const copy = "/Users/x/Library/Application Support/claude-multiprofile/apps/Claude Helper.app";
  const found = parseRunningCopies(`  501 ${copy}/Contents/MacOS/Claude`, copy);

  assert.equal(found.length, 1);
  assert.equal(found[0].pid, "501");
  assert.ok(!found[0].command.includes("--user-data-dir="));
});

// ---------------------------------------------------------------------------
// shell.js - is this terminal running the aliases that are on disk?
// ---------------------------------------------------------------------------

test("isSessionShell: recognises a session, ignores a one-shot command shell", async () => {
  const { isSessionShell } = await import("../src/shell.js");

  // Terminal.app starts a login shell, which ps shows with a leading dash.
  assert.equal(isSessionShell("-zsh"), true);
  assert.equal(isSessionShell("/bin/zsh"), true);
  assert.equal(isSessionShell("/opt/homebrew/bin/fish"), true);

  // `zsh -c ...` runs one command and exits, so it holds no alias state the
  // user could act on. It is also how scripts invoke this tool, and warning
  // about a shell that lived for milliseconds would be noise.
  assert.equal(isSessionShell("/bin/zsh -c 'claude-multiprofile status'"), false);

  assert.equal(isSessionShell("/Applications/Claude.app/Contents/MacOS/Claude"), false);
  assert.equal(isSessionShell("node /usr/local/bin/claude-multiprofile"), false);
  assert.equal(isSessionShell(""), false);
});

test("parsePsRecord: pulls the start time out from between ppid and command", async () => {
  const { parsePsRecord } = await import("../src/shell.js");

  // lstart contains spaces, so the date has to be matched by shape rather
  // than by splitting on whitespace.
  const rec = parsePsRecord("66716 Fri Sep 18 20:13:15 2026     /bin/zsh -i");
  assert.equal(rec.ppid, 66716);
  assert.equal(rec.command, "/bin/zsh -i");
  assert.equal(new Date(rec.startedAt).getFullYear(), 2026);

  // ps space-pads single-digit days.
  assert.ok(parsePsRecord("1 Mon Sep  8 09:04:01 2026 -zsh"));

  assert.equal(parsePsRecord("not a ps line"), null);
  assert.equal(parsePsRecord(""), null);
});

test("aliasSessionState: only reports stale when both times are known", async () => {
  const { aliasSessionState } = await import("../src/shell.js");

  const opened = Date.parse("2026-09-18T19:00:00Z");
  const changed = Date.parse("2026-09-18T20:00:00Z");

  assert.equal(aliasSessionState(opened, changed), "stale");
  assert.equal(aliasSessionState(changed, opened), "current");

  // A missing half must never produce a warning. Sending someone to
  // re-source a file that was already fine is worse than staying quiet,
  // and an rc block written before stamping existed has no timestamp.
  assert.equal(aliasSessionState(null, changed), "unknown");
  assert.equal(aliasSessionState(opened, null), "unknown");
  assert.equal(aliasSessionState(null, null), "unknown");
});

test("reportStaleSession: warns only when the terminal predates the aliases", async () => {
  const { reportStaleSession } = await import("../src/commands/status.js");

  const capture = (session, writtenAt) => {
    const lines = [];
    const real = console.log;
    console.log = (s) => lines.push(String(s));
    try {
      reportStaleSession("zsh", session, writtenAt);
    } finally {
      console.log = real;
    }
    return lines.join("\n");
  };

  const opened = Date.parse("2026-09-18T19:00:00Z");
  const changed = Date.parse("2026-09-18T20:00:00Z");

  const stale = capture({ pid: 1, startedAt: opened }, changed);
  assert.match(stale, /older than the aliases/);
  // The remedy has to be in the output; a warning with no way out of it is
  // just noise.
  assert.match(stale, /source ~\/\.zshrc/);

  // A session started after the change is fine, and so is either half being
  // unknown. None of these may print anything at all.
  assert.equal(capture({ pid: 1, startedAt: changed }, opened), "");
  assert.equal(capture(null, changed), "");
  assert.equal(capture({ pid: 1, startedAt: opened }, null), "");
});

test("parseManagedLine: reads fish functions as well as zsh aliases", async () => {
  const { parseManagedLine, buildAliasLine } = await import("../src/shell.js");

  assert.equal(parseManagedLine(`alias claude-work='CLAUDE_CONFIG_DIR="/c" claude'`), "claude-work");

  // Fish cannot express an env-prefixed alias, so buildAliasLine emits a
  // function. Matching only `alias ` made every fish entry invisible here,
  // and because addAlias rebuilds the block from what this returns, adding a
  // second fish profile silently dropped the first one's function.
  const fish = buildAliasLine("fish", "claude-work", "/c");
  assert.equal(parseManagedLine(fish), "claude-work");
  assert.equal(parseManagedLine(buildAliasLine("fish", "claude-a", "/a", "/a/gh")), "claude-a");

  // Comments and blanks inside the block define nothing.
  assert.equal(parseManagedLine("# Managed by claude-multiprofile."), null);
  assert.equal(parseManagedLine("# updated 2026-09-18T20:00:00.000Z"), null);
  assert.equal(parseManagedLine(""), null);
  assert.equal(parseManagedLine("   "), null);
});

// ---------------------------------------------------------------------------
// appclone.js - a copy that updated itself (issue #9)
// ---------------------------------------------------------------------------

test("compareCloneVersions: a copy ahead of its source is not stale", async () => {
  const { compareCloneVersions } = await import("../src/appclone.js");

  // The reported case: Claude's updater ran inside the copy and took it past
  // /Applications. Treating any difference as staleness made `doctor --fix`
  // offer to replace it with the older build.
  assert.equal(compareCloneVersions("2.9939.2", "2.7032.0"), "ahead");
  assert.equal(compareCloneVersions("2.7032.0", "2.9939.2"), "behind");
  assert.equal(compareCloneVersions("2.9939.2", "2.9939.2"), "current");

  // Numeric, not lexical: "10" sorts before "9" as a string.
  assert.equal(compareCloneVersions("2.10.0", "2.9.0"), "ahead");
  assert.equal(compareCloneVersions("1.52386.0", "2.9939.2"), "behind");

  // An unreadable version must never trigger a rebuild.
  assert.equal(compareCloneVersions(null, "2.9939.2"), "unknown");
  assert.equal(compareCloneVersions("2.9939.2", null), "unknown");
});

test("cloneIsStale: only a missing or older copy needs building", async () => {
  const { cloneIsStale } = await import("../src/appclone.js");
  // Missing is stale; this path does not need a real app on disk.
  assert.equal(cloneIsStale("/nonexistent/Claude x.app", "/Applications/Claude.app"), true);
});

test("finderInfoHasCustomIcon: reads the kHasCustomIcon bit from xattr output", async () => {
  const { finderInfoHasCustomIcon } = await import("../src/appclone.js");

  // Captured from a copy the tool had just tinted.
  const tinted =
    "00 00 00 00 00 00 00 00 04 00 00 00 00 00 00 00 \n" +
    "00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 \n";
  assert.equal(finderInfoHasCustomIcon(tinted), true);

  // Other Finder flags set (0x0040 in byte 9), custom icon not.
  const other = "00 00 00 00 00 00 00 00 00 40 00 00 00 00 00 00";
  assert.equal(finderInfoHasCustomIcon(other), false);

  assert.equal(finderInfoHasCustomIcon(""), false);
  assert.equal(finderInfoHasCustomIcon("00 00 00"), false);
  assert.equal(finderInfoHasCustomIcon(undefined), false);
});

test("hasCustomIcon: no Icon\\r file means no colour, whatever the flags say", async () => {
  const { hasCustomIcon } = await import("../src/appclone.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-icon-"));
  // An update swaps the whole bundle directory, so the Icon\r file is the
  // first thing to go. Without it Finder has no image to show.
  assert.equal(hasCustomIcon(dir), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// updates.js - per-profile update blocking (managed updates)
// ---------------------------------------------------------------------------
//
// The folder these write is also where a user keeps their own third-party
// inference setup, so the invariants that matter are about what is NEVER
// touched, as much as what is written.

test("blockUpdates: writes the verified layout, and only once", async () => {
  const { blockUpdates, updateBlockState, localConfigRootFor } = await import("../src/updates.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-upd-"));
  const dataDir = path.join(root, "Claude-WORK");

  assert.equal(updateBlockState(dataDir).state, "absent");
  assert.equal(blockUpdates(dataDir), "created");
  assert.equal(updateBlockState(dataDir).state, "blocked");
  assert.equal(blockUpdates(dataDir), "already", "idempotent");

  // The same shape Claude itself writes, with only the key added.
  const lib = path.join(localConfigRootFor(dataDir), "configLibrary");
  const meta = JSON.parse(fs.readFileSync(path.join(lib, "_meta.json"), "utf8"));
  assert.match(meta.appliedId, /^[a-f0-9-]{36}$/, "Claude only accepts a lowercase UUID id");
  assert.deepEqual(meta.entries, [{ id: meta.appliedId, name: "Default" }]);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(lib, `${meta.appliedId}.json`), "utf8")),
    { disableAutoUpdates: true }
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("blockUpdates: never edits a configuration it did not write", async () => {
  const { blockUpdates, unblockUpdates, updateBlockState, localConfigRootFor } = await import("../src/updates.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-upd-"));
  const dataDir = path.join(root, "Claude-WORK");

  // Someone's own third-party inference setup, in the same folder.
  const lib = path.join(localConfigRootFor(dataDir), "configLibrary");
  fs.mkdirSync(lib, { recursive: true });
  const theirs = { inferenceProvider: "bedrock", awsRegion: "us-east-1" };
  fs.writeFileSync(path.join(lib, "11111111-1111-1111-1111-111111111111.json"), JSON.stringify(theirs));
  const theirMeta = { appliedId: "11111111-1111-1111-1111-111111111111", entries: [{ id: "11111111-1111-1111-1111-111111111111", name: "Bedrock" }] };
  fs.writeFileSync(path.join(lib, "_meta.json"), JSON.stringify(theirMeta));
  const before = fs.readdirSync(lib).sort().map((f) => [f, fs.readFileSync(path.join(lib, f), "utf8")]);

  assert.equal(updateBlockState(dataDir).state, "foreign");
  assert.equal(blockUpdates(dataDir), "foreign");
  assert.equal(unblockUpdates(dataDir), false);
  const after = fs.readdirSync(lib).sort().map((f) => [f, fs.readFileSync(path.join(lib, f), "utf8")]);
  assert.deepEqual(after, before, "byte-identical");
  fs.rmSync(root, { recursive: true, force: true });
});

test("unblockUpdates and moveUpdateBlock: act on the tool's own block only", async () => {
  const { blockUpdates, unblockUpdates, moveUpdateBlock, updateBlockState, localConfigRootFor } = await import("../src/updates.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-upd-"));
  const oldDir = path.join(root, "Claude-OLD");
  const newDir = path.join(root, "Claude-NEW");

  blockUpdates(oldDir);
  // Claude derives the folder from the data dir, so a rename must carry it.
  assert.equal(moveUpdateBlock(oldDir, newDir), true);
  assert.equal(updateBlockState(newDir).state, "blocked");
  assert.equal(updateBlockState(oldDir).state, "absent");

  assert.equal(unblockUpdates(newDir), true);
  assert.equal(updateBlockState(newDir).state, "absent");
  assert.equal(fs.existsSync(localConfigRootFor(newDir)), false, "an emptied -3p folder is removed");
  fs.rmSync(root, { recursive: true, force: true });
});

test("localConfigRootFor and wantsUpdateBlock", async () => {
  const { localConfigRootFor, wantsUpdateBlock } = await import("../src/updates.js");
  // Claude's own rule: a data dir already ending in -3p is used as is.
  assert.equal(localConfigRootFor("/x/Claude-WORK"), "/x/Claude-WORK-3p");
  assert.equal(localConfigRootFor("/x/Claude-3p"), "/x/Claude-3p");
  // Blocking is the default; only an explicit choice turns it off.
  assert.equal(wantsUpdateBlock({ desktop: {} }), true);
  assert.equal(wantsUpdateBlock({ desktop: { selfUpdate: false } }), true);
  assert.equal(wantsUpdateBlock({ desktop: { selfUpdate: true } }), false);
  assert.equal(wantsUpdateBlock({ desktop: null }), false);
});

test("dataDirInUse: an exact data folder, never a longer one", async () => {
  const { dataDirInUse } = await import("../src/desktop.js");
  const ps = [
    "  101 /Apps/Claude work.app/Contents/MacOS/Claude --user-data-dir=/Users/x/Library/Application Support/Claude-WORK2",
    "  102 /Applications/Claude.app/Contents/MacOS/Claude",
  ].join("\n");
  assert.equal(dataDirInUse("/Users/x/Library/Application Support/Claude-WORK", ps), false, "WORK is not WORK2");
  assert.equal(dataDirInUse("/Users/x/Library/Application Support/Claude-WORK2", ps), true);
  const trailing = "  103 /x/Claude --user-data-dir=/Users/x/Library/Application Support/Claude-WORK --flag";
  assert.equal(dataDirInUse("/Users/x/Library/Application Support/Claude-WORK", trailing), true);
});

test("buildLaunchAppleScript: a profile with its own copy goes through the helper, with a fallback", async (t) => {
  const { buildLaunchAppleScript, launcherCodeConfigDir, launcherGhConfigDir, launcherUsesHelper } = await import("../src/desktop.js");
  const helper = {
    path: "/Users/x/Library/Application Support/claude-multiprofile/bin/launch.js",
    source: "/Applications/Claude.app",
    hue: "160",
    label: "Claude WORK",
  };
  const clone = "/Users/x/Library/Application Support/claude-multiprofile/apps/Claude work.app";
  const s = buildLaunchAppleScript("/Users/x/Claude-WORK", clone, "/c", "/c/gh", true, helper);
  assert.ok(s.includes("claude-multiprofile/bin/launch.js"), "calls the helper");
  // If the helper file is missing, the launcher must still open Claude
  // exactly as it did before, or the helper becomes a way to break launching.
  const legacy = buildLaunchAppleScript("/Users/x/Claude-WORK", clone, "/c", "/c/gh", true);
  const legacyLine = legacy.slice('do shell script "'.length, -1);
  assert.ok(s.includes(`else ${legacyLine} fi`), "the fallback is the pre-helper line, verbatim");
  // No dedicated copy: no helper, whatever is passed.
  assert.ok(!buildLaunchAppleScript("/d", "/Applications/Claude.app", null, null, false, helper).includes("launch.js"));

  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  // It must compile, and doctor must still read the env back out of it.
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "l.applescript");
  const app = path.join(root, "L.app");
  // An apostrophe in the home folder reaches the helper path too.
  const odd = { ...helper, path: path.join(root, "o'brien", "claude-multiprofile", "bin", "launch.js") };
  fs.writeFileSync(src, buildLaunchAppleScript(path.join(root, "data"), clone, path.join(root, "o'brien-cfg"), "/c/gh", true, odd));
  execFileSync("/usr/bin/osacompile", ["-o", app, src], { stdio: "pipe" });
  assert.equal(launcherCodeConfigDir(app), path.join(root, "o'brien-cfg"), "env still readable, apostrophe and all");
  assert.equal(launcherGhConfigDir(app), "/c/gh");
  assert.equal(launcherUsesHelper(app), true);
});

test("launch helper: decides by version and by which profile a copy is running on", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "launch.js");
  fs.writeFileSync(helper, HELPER_JS);

  // Stand-in apps: only Info.plist is read before anything is launched.
  const fakeApp = (name, version) => {
    const dir = path.join(root, name, "Contents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`
    );
    return path.join(root, name);
  };
  const source = fakeApp("Source.app", "2.10.0");
  const decide = (clone) =>
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", helper, clone, source, "", path.join(root, "data"), "Claude T", "-a", clone], {
      encoding: "utf8",
      env: { ...process.env, CMP_LAUNCH_DRY_RUN: "1" },
    }).trim();

  // Numeric, not lexical: 2.9.0 is behind 2.10.0.
  assert.equal(decide(fakeApp("Behind.app", "2.9.0")), "not running: would-refresh 2.9.0 -> 2.10.0");
  assert.equal(decide(fakeApp("Current.app", "2.10.0")), "not running: current");
  // A copy that updated itself past its source is kept, never downgraded.
  assert.equal(decide(fakeApp("Ahead.app", "2.11.0")), "not running: current");
  assert.equal(decide(path.join(root, "Missing.app")), "not running: unknown");
});

test("compileApp: refuses a launcher path that is the app it opens, case-insensitively", async () => {
  const { compileApp } = await import("../src/desktop.js");
  // Found the hard way: on a case-insensitive disk, "Claude HT.app" and
  // "Claude ht.app" are one folder. Writing the launcher there deleted the
  // copy, and the launcher then opened itself in a loop.
  assert.throws(
    () => compileApp({ name: "x", dataDir: "/d", appPath: "/tmp/Claude HT.app", claudeAppPath: "/tmp/Claude ht.app", dedicatedBundle: true }),
    /same as the app it opens/
  );
});

test("launch helper: never opens something that is not Claude", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "launch.js"), HELPER_JS);
  // A launcher (an AppleScript applet) where the copy should be: opening it
  // would run the helper again.
  const applet = path.join(root, "Applet.app", "Contents");
  fs.mkdirSync(applet, { recursive: true });
  fs.writeFileSync(path.join(applet, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.claude-multiprofile.x</string><key>CFBundleShortVersionString</key><string>1.0</string></dict></plist>`);
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", path.join(root, "launch.js"),
    path.join(root, "Applet.app"), "/Applications/Claude.app", "", path.join(root, "d"), "T", "-a", path.join(root, "Applet.app")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_DRY_RUN: "1" } }).trim();
  assert.equal(out, "refused: not Claude");
});

// ---------------------------------------------------------------------------
// state.js and upgrade.js - installing is not the same as applying
// ---------------------------------------------------------------------------

test("fixPassDue: reminds until the installed version's fixes have run", async () => {
  const { fixPassDue } = await import("../src/state.js");
  // The v0.1.29 case: upgraded, profiles present, fixes never applied.
  assert.equal(fixPassDue("0.1.30", 1, undefined), true, "profiles older than the record itself");
  assert.equal(fixPassDue("0.1.30", 1, "0.1.29"), true);
  assert.equal(fixPassDue("0.1.30", 1, "0.1.30"), false);
  // Numeric: 0.1.9 applied, 0.1.10 installed, is behind.
  assert.equal(fixPassDue("0.1.10", 2, "0.1.9"), true);
  // Nothing to apply without profiles, and never nag on an unknown version.
  assert.equal(fixPassDue("0.1.30", 0, undefined), false);
  assert.equal(fixPassDue(null, 3, "0.1.1"), false);
  // Running an older build than the one last applied is not a reason to nag.
  assert.equal(fixPassDue("0.1.29", 1, "0.1.30"), false);
});

test("upgrade installArgs: the exact version it looked up, asked of the registry", async () => {
  const { installArgs } = await import("../src/commands/upgrade.js");
  const a = installArgs("0.1.30");
  // Resolving "latest" a second time let npm answer from a stale cache and
  // reinstall the previous version.
  assert.ok(a.includes("claude-multiprofile@0.1.30"));
  assert.ok(!a.some((x) => x.endsWith("@latest")));
  assert.ok(a.includes("--prefer-online"));
});

// ---------------------------------------------------------------------------
// code.js - seeding a new Code profile from an allowlist
// ---------------------------------------------------------------------------
//
// Seeding used to copy all of ~/.claude and delete three credential names.
// On a real machine that put 34 of the default account's conversations into
// a work profile. What must NEVER arrive matters as much as what should.

function fakeClaudeHome(root) {
  const src = path.join(root, "home", ".claude");
  const w = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), body);
  };
  w("settings.json", JSON.stringify({ hooks: { Stop: [{ command: `node "${src}/hooks/h.mjs" --x` }] }, statusLine: `${src}/not-copied.sh` }));
  w("CLAUDE.md", "# mine");
  w("skills/a/SKILL.md", "skill");
  w("hooks/h.mjs", "hook");
  w("plugins/installed_plugins.json", JSON.stringify({ plugins: { p: [{ installPath: `${src}/plugins/cache/p/1.0.0` }] } }));
  w("plugins/cache/p/1.0.0/plugin.json", "{}");
  w("plugins/data/p/state.json", "{}");
  w("plugins/synced/x.json", "{}");
  // Using the account: none of this may arrive.
  w("projects/-Users-x-code/11111111-aaaa.jsonl", "{\"conversation\":true}");
  w("history.jsonl", "{\"prompt\":\"secret plans\"}");
  w("sessions/s.json", "{}");
  w("shell-snapshots/snap.sh", "export X=1");
  w("file-history/f", "x");
  w(".credentials.json", "{}");
  w("session-token.json", "{\"a future credential we do not know about\":1}");
  const userCfg = path.join(root, "home", ".claude.json");
  fs.writeFileSync(userCfg, JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" }, userID: "u", mcpServers: { fs: { command: "npx" } } }));
  return { src, userCfg };
}

test("seedConfigDir: copies setup, never conversations, history, sessions or credentials", async () => {
  const { seedConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-seed-"));
  const { src, userCfg } = fakeClaudeHome(root);
  const dst = path.join(root, "home", ".claude-work");

  const s = seedConfigDir(src, dst, { userConfigFile: userCfg });
  assert.deepEqual(s.items.sort(), ["CLAUDE.md", "hooks", "settings.json", "skills"]);
  assert.equal(s.plugins, true);
  assert.equal(s.mcpServers, 1);

  for (const never of ["projects", "history.jsonl", "sessions", "shell-snapshots", "file-history",
    ".credentials.json", "session-token.json", "plugins/data", "plugins/synced"]) {
    assert.equal(fs.existsSync(path.join(dst, never)), false, `${never} must not be copied`);
  }
  // Only mcpServers leaves ~/.claude.json: no identity, no account data.
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dst, ".claude.json"), "utf8"))), ["mcpServers"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedConfigDir: paths into the old profile follow the copy, and only where the copy exists", async () => {
  const { seedConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-seed-"));
  const { src, userCfg } = fakeClaudeHome(root);
  const dst = path.join(root, "home", ".claude-work");
  seedConfigDir(src, dst, { userConfigFile: userCfg });

  const plugins = JSON.parse(fs.readFileSync(path.join(dst, "plugins", "installed_plugins.json"), "utf8"));
  assert.equal(plugins.plugins.p[0].installPath, `${dst}/plugins/cache/p/1.0.0`, "plugin loads from its own copy");

  const settings = JSON.parse(fs.readFileSync(path.join(dst, "settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop[0].command, `node "${dst}/hooks/h.mjs" --x`, "arguments and quotes survive");
  // Not copied, so rewriting it would break it: it keeps pointing at the source.
  assert.equal(settings.statusLine, `${src}/not-copied.sh`);
  fs.rmSync(root, { recursive: true, force: true });
});

test("rebasePaths: tilde, $HOME and absolute forms, and never a longer sibling name", async () => {
  const { rebasePaths } = await import("../src/code.js");
  const o = { home: "/Users/x", exists: () => true };
  const from = "/Users/x/.claude";
  const to = "/Users/x/.claude-work";
  assert.equal(rebasePaths("bash ~/.claude/hooks/a.sh", from, to, o), "bash ~/.claude-work/hooks/a.sh");
  assert.equal(rebasePaths("$HOME/.claude/hooks/a.sh", from, to, o), "$HOME/.claude-work/hooks/a.sh");
  assert.equal(rebasePaths("${HOME}/.claude/x", from, to, o), "${HOME}/.claude-work/x");
  assert.equal(rebasePaths("/Users/x/.claude/x y", from, to, o), "/Users/x/.claude-work/x y");
  // ~/.claude-ipsy/ is another profile, not a path under ~/.claude/.
  assert.equal(rebasePaths("/Users/x/.claude-ipsy/x", from, to, o), "/Users/x/.claude-ipsy/x");
  assert.equal(rebasePaths("~/.claude/x", from, to, { ...o, exists: () => false }), "~/.claude/x");
});

test("copiedTranscripts and pathsIntoOtherProfile: what doctor reports about old seeds", async () => {
  const { copiedTranscripts, pathsIntoOtherProfile } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-seed-"));
  const a = path.join(root, ".claude");
  const b = path.join(root, ".claude-work");
  const w = (p, body = "{}") => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  w(path.join(a, "projects/p1/s1.jsonl"));
  w(path.join(a, "projects/p1/s2.jsonl"));
  w(path.join(b, "projects/p1/s1.jsonl")); // copied by an old seed
  w(path.join(b, "projects/p2/s9.jsonl")); // its own
  assert.equal(copiedTranscripts(b, a), 1);

  w(path.join(b, "plugins/cache/have/x"));
  const manifest = path.join(b, "plugins/installed_plugins.json");
  w(manifest, JSON.stringify({ x: `${a}/plugins/cache/have`, y: `${a}/plugins/cache/missing` }));
  assert.deepEqual(pathsIntoOtherProfile(manifest, a, b), { rebasable: 1, stuck: 1 });
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// desktop.js - MCP connectors for a Desktop profile
// ---------------------------------------------------------------------------

function fakeDesktopSource(root, servers) {
  const src = path.join(root, "source.json");
  fs.writeFileSync(src, JSON.stringify({ preferences: { theme: "dark" }, mcpServers: servers }));
  return src;
}

test("seedDesktopMcpServers: a fresh profile gets the default profile's connectors", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  const sourceFile = fakeDesktopSource(root, { atlassian: { command: "uvx" }, zeplin: { command: "npx" } });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);

  const r = seedDesktopMcpServers(dataDir, { sourceFile });
  assert.equal(r.status, "seeded");
  assert.deepEqual(r.added.sort(), ["atlassian", "zeplin"]);
  assert.equal(r.total, 2);
  const written = JSON.parse(fs.readFileSync(desktopConfigFile(dataDir), "utf8"));
  assert.deepEqual(Object.keys(written.mcpServers).sort(), ["atlassian", "zeplin"]);
  // The source's preferences are the default profile's, not this one's.
  assert.equal("preferences" in written, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedDesktopMcpServers: the profile's own preferences and hand-added servers survive", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  const sourceFile = fakeDesktopSource(root, { atlassian: { command: "uvx" } });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);
  fs.writeFileSync(
    desktopConfigFile(dataDir),
    JSON.stringify({ preferences: { locale: "it" }, mcpServers: { mine: { command: "x" } } })
  );

  const r = seedDesktopMcpServers(dataDir, { sourceFile });
  assert.equal(r.status, "seeded");
  assert.deepEqual(r.added, ["atlassian"]);
  const written = JSON.parse(fs.readFileSync(desktopConfigFile(dataDir), "utf8"));
  assert.deepEqual(written.preferences, { locale: "it" });
  assert.deepEqual(Object.keys(written.mcpServers).sort(), ["atlassian", "mine"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedDesktopMcpServers: idempotent, and a nothing-to-do source is not an error", async () => {
  const { seedDesktopMcpServers } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  const sourceFile = fakeDesktopSource(root, { atlassian: { command: "uvx" } });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);

  assert.equal(seedDesktopMcpServers(dataDir, { sourceFile }).status, "seeded");
  const second = seedDesktopMcpServers(dataDir, { sourceFile });
  assert.equal(second.status, "current");
  assert.equal(second.total, 1);

  const empty = fakeDesktopSource(root, {});
  assert.equal(seedDesktopMcpServers(dataDir, { sourceFile: empty }).status, "none");
  assert.equal(
    seedDesktopMcpServers(dataDir, { sourceFile: path.join(root, "nope.json") }).status,
    "none"
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedDesktopMcpServers: a config we cannot parse is reported, never rewritten", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  const sourceFile = fakeDesktopSource(root, { atlassian: { command: "uvx" } });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);
  const target = desktopConfigFile(dataDir);
  fs.writeFileSync(target, "{ not json");

  const r = seedDesktopMcpServers(dataDir, { sourceFile });
  assert.equal(r.status, "foreign");
  assert.equal(fs.readFileSync(target, "utf8"), "{ not json");
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedDesktopMcpServers: never replaces a connector the profile already has", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  // Same name in both: the default profile's carries the personal token.
  const sourceFile = fakeDesktopSource(root, {
    github: { command: "gh-mcp", env: { GITHUB_TOKEN: "personal" } },
    zeplin: { command: "npx" },
  });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);
  fs.writeFileSync(
    desktopConfigFile(dataDir),
    JSON.stringify({ mcpServers: { github: { command: "gh-mcp", env: { GITHUB_TOKEN: "work" } } } })
  );

  const r = seedDesktopMcpServers(dataDir, { sourceFile });
  assert.deepEqual(r.added, ["zeplin"], "only what was missing is added");
  const written = JSON.parse(fs.readFileSync(desktopConfigFile(dataDir), "utf8"));
  assert.equal(written.mcpServers.github.env.GITHUB_TOKEN, "work", "the work token survives");

  // Nothing missing any more: a second run changes nothing.
  assert.equal(seedDesktopMcpServers(dataDir, { sourceFile }).status, "current");
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedDesktopMcpServers: `only` copies just the connectors picked", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dmcp-"));
  const sourceFile = fakeDesktopSource(root, { a: { command: "a" }, b: { command: "b" }, c: { command: "c" } });
  const dataDir = path.join(root, "Claude-WORK");
  fs.mkdirSync(dataDir);

  const r = seedDesktopMcpServers(dataDir, { sourceFile, only: ["b"] });
  assert.deepEqual(r.added, ["b"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(desktopConfigFile(dataDir), "utf8")).mcpServers), ["b"]);
  assert.equal(seedDesktopMcpServers(dataDir, { sourceFile, only: [] }).status, "none");
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// #10 - settings paths that point at the default profile on purpose
// ---------------------------------------------------------------------------

function twoProfiles(root) {
  const def = path.join(root, ".claude");
  const prof = path.join(root, ".claude-work");
  for (const d of [def, prof]) {
    fs.mkdirSync(path.join(d, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(d, "CLAUDE.md"), "x");
    fs.writeFileSync(path.join(d, "hooks", "h.sh"), "x");
  }
  return { def, prof };
}

test("rebaseJsonFile with SETTINGS_REBASE_KEYS: hooks follow the profile, claudeMdExcludes does not", async () => {
  const { rebaseJsonFile, SETTINGS_REBASE_KEYS } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-i10-"));
  const { def, prof } = twoProfiles(root);
  const file = path.join(prof, "settings.json");
  // The reported setup: a work profile excluding the default CLAUDE.md, so it
  // is not loaded as a parent-folder file. v0.1.31 turned this into the
  // profile's own CLAUDE.md, reversing it.
  fs.writeFileSync(file, JSON.stringify({
    claudeMdExcludes: [`${def}/CLAUDE.md`],
    permissions: { allow: [`Read(${def}/CLAUDE.md)`] },
    hooks: { Stop: [{ command: `${def}/hooks/h.sh` }] },
    statusLine: { command: `${def}/hooks/h.sh` },
  }));
  rebaseJsonFile(file, def, prof, { keys: SETTINGS_REBASE_KEYS });
  const out = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(out.claudeMdExcludes, [`${def}/CLAUDE.md`], "left pointing at the default on purpose");
  assert.deepEqual(out.permissions.allow, [`Read(${def}/CLAUDE.md)`]);
  assert.equal(out.hooks.Stop[0].command, `${prof}/hooks/h.sh`);
  assert.equal(out.statusLine.command, `${prof}/hooks/h.sh`);
  fs.rmSync(root, { recursive: true, force: true });
});

test("flippedClaudeMdExcludes: restores what v0.1.31 reversed, and nothing else", async () => {
  const { flippedClaudeMdExcludes } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-i10-"));
  const { def, prof } = twoProfiles(root);
  const file = path.join(prof, "settings.json");
  const elsewhere = path.join(root, "other", "CLAUDE.md");
  fs.writeFileSync(file, JSON.stringify({
    claudeMdExcludes: [`${prof}/CLAUDE.md`, elsewhere, `${prof}/not-in-default.md`],
    model: "opus",
  }));

  const preview = flippedClaudeMdExcludes(file, prof, def);
  assert.deepEqual(preview, [{ from: `${prof}/CLAUDE.md`, to: `${def}/CLAUDE.md` }]);
  assert.match(fs.readFileSync(file, "utf8"), /claude-work\/CLAUDE\.md/, "a preview changes nothing");

  flippedClaudeMdExcludes(file, prof, def, { apply: true });
  const out = JSON.parse(fs.readFileSync(file, "utf8"));
  // Only an entry whose default-profile counterpart exists goes back.
  assert.deepEqual(out.claudeMdExcludes, [`${def}/CLAUDE.md`, elsewhere, `${prof}/not-in-default.md`]);
  assert.equal(out.model, "opus", "the rest of the file is untouched");
  assert.deepEqual(flippedClaudeMdExcludes(file, prof, def), [], "nothing left to restore");
  fs.rmSync(root, { recursive: true, force: true });
});

test("seedConfigDir: a new profile keeps claudeMdExcludes pointing where it pointed", async () => {
  const { seedConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-i10-"));
  const src = path.join(root, ".claude");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "CLAUDE.md"), "x");
  fs.writeFileSync(path.join(src, "settings.json"), JSON.stringify({ claudeMdExcludes: [`${src}/CLAUDE.md`] }));
  const dst = path.join(root, ".claude-work");
  seedConfigDir(src, dst, { userConfigFile: path.join(root, "none.json") });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dst, "settings.json"), "utf8")).claudeMdExcludes, [`${src}/CLAUDE.md`]);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// snapshot.js - doctor --fix can be undone
// ---------------------------------------------------------------------------
//
// Driven through the real CLI in a sandboxed HOME and config folder, because
// the point is the round trip: what --fix changed, --undo puts back.

test("doctor --undo puts back what doctor --fix changed, and never clobbers later edits", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-undo-"));
  const home = path.join(root, "home");
  const cfg = path.join(root, "config");
  const work = path.join(home, ".claude-work");
  for (const d of [path.join(home, ".claude"), work]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "CLAUDE.md"), "x");
  }
  const settings = path.join(work, "settings.json");
  // The state v0.1.31's --fix left behind (#10): something --fix now changes.
  const damaged = JSON.stringify({ claudeMdExcludes: [path.join(work, "CLAUDE.md")] });
  fs.writeFileSync(settings, damaged);
  fs.mkdirSync(path.join(cfg, "claude-multiprofile"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "claude-multiprofile", "profiles.json"), JSON.stringify({
    version: 1,
    profiles: [{ name: "work", type: "code", desktop: null, code: { configDir: work, aliasName: "claude-work", shell: "zsh", rcPath: path.join(home, ".zshrc") } }],
  }));
  const run = (...args) => execFileSync(process.execPath, [path.resolve("bin/claude-multiprofile.js"), "doctor", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, NO_COLOR: "1" },
    timeout: 60_000,
  });

  const fixed = run("--fix");
  assert.match(fixed, /doctor --undo/, "a run that changed files says how to undo it");
  assert.notEqual(fs.readFileSync(settings, "utf8"), damaged, "--fix changed the file");

  run("--undo");
  assert.equal(fs.readFileSync(settings, "utf8"), damaged, "--undo restored it byte for byte");
  assert.match(run("--undo"), /Nothing to undo/, "and that snapshot is used up");

  // An edit made after the fix is never overwritten without --force.
  run("--fix");
  fs.writeFileSync(settings, JSON.stringify({ claudeMdExcludes: [], mine: true }));
  assert.match(run("--undo"), /changed since that run/);
  assert.match(fs.readFileSync(settings, "utf8"), /"mine":true/);
  run("--undo", "--force");
  assert.equal(fs.readFileSync(settings, "utf8"), damaged);

  fs.rmSync(root, { recursive: true, force: true });
});

test("doctor: a copy that is behind is information when its launcher updates it, a warning when nothing will", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("compiles real launchers with osacompile");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-behind-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cfg = path.join(root, "config");
  const appSupport = path.join(home, "Library", "Application Support");
  const plist = (version) =>
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;
  const fakeApp = (dir, version) => {
    fs.mkdirSync(path.join(dir, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Contents", "Info.plist"), plist(version));
  };
  const source = path.join(root, "Source.app");
  fakeApp(source, "2.0.0");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, NO_COLOR: "1" };
  const profiles = [];
  for (const [name, managed] of [["managed", true], ["direct", false]]) {
    const clone = path.join(appSupport, "claude-multiprofile", "apps", `Claude ${name}.app`);
    fakeApp(clone, "1.0.0"); // behind the source
    const dataDir = path.join(appSupport, `Claude-${name.toUpperCase()}`);
    fs.mkdirSync(dataDir, { recursive: true });
    const appPath = path.join(home, "Applications", `Claude ${name.toUpperCase()}.app`);
    // Build the launcher in a child, so the helper lands in the sandboxed HOME.
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { compileApp } from ${JSON.stringify(path.resolve("src/desktop.js"))};
      compileApp(${JSON.stringify({ name, dataDir, appPath, claudeAppPath: clone, dedicatedBundle: true, ...(managed ? { sourceAppPath: source } : {}) })});
    `], { env });
    profiles.push({ name, type: "desktop", code: null, desktop: { dataDir, appPath, claudeAppPath: source, color: null } });
  }
  fs.mkdirSync(path.join(cfg, "claude-multiprofile"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "claude-multiprofile", "profiles.json"), JSON.stringify({ version: 1, profiles }));

  const out = execFileSync(process.execPath, [path.resolve("bin/claude-multiprofile.js"), "doctor"], { encoding: "utf8", env, timeout: 60_000 });
  const section = out.slice(out.indexOf("Per-profile Claude copies"), out.indexOf("Profile updates"));
  assert.match(section, /ℹ managed: will update from Claude 1\.0\.0 to 2\.0\.0 the next time you open it/);
  assert.doesNotMatch(section, /⚠ managed:/, "the managed profile is not a warning");
  assert.match(section, /⚠ direct: copy is Claude 1\.0\.0, but 2\.0\.0 is installed/);
  assert.match(section, /Nothing updates it on its own/);
});

// ---------------------------------------------------------------------------
// #13 - macOS 27 force-quits what a quitting launcher started
// ---------------------------------------------------------------------------
//
// On macOS 27, about a second after an app quits, loginwindow force-quits
// every process that app is responsible for. A launcher that started the
// helper in the background and quit had it killed part-way through an update.
// Reproduced and fixed through a real launcher click on 27.0.1.

test("buildLaunchAppleScript: the launcher waits for the helper instead of backgrounding it", async () => {
  const { buildLaunchAppleScript } = await import("../src/desktop.js");
  const helper = { path: "/x/claude-multiprofile/bin/launch.js", source: "/Applications/Claude.app", hue: "", label: "Claude W" };
  const s = buildLaunchAppleScript("/d", "/x/apps/Claude w.app", null, null, true, helper);
  assert.match(s, /2>&1; else /, "the helper runs in the foreground");
  assert.doesNotMatch(s, /launch\.js[^\n]*2>&1 & else /, "never in the background");
});

test("launcherWaitsForHelper: tells a pre-0.1.34 launcher from a current one", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { buildLaunchAppleScript, launcherWaitsForHelper } = await import("../src/desktop.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-wait-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = { path: path.join(root, "claude-multiprofile", "bin", "launch.js"), source: "/Applications/Claude.app", hue: "", label: "Claude W" };
  const compile = (name, script) => {
    const src = path.join(root, `${name}.applescript`);
    fs.writeFileSync(src, script);
    execFileSync("/usr/bin/osacompile", ["-o", path.join(root, `${name}.app`), src], { stdio: "pipe" });
    return path.join(root, `${name}.app`);
  };
  const current = compile("Current", buildLaunchAppleScript("/d", "/x/apps/Claude w.app", null, null, true, helper));
  // What v0.1.29 to v0.1.33 generated: the same call, backgrounded.
  const old = compile("Old", buildLaunchAppleScript("/d", "/x/apps/Claude w.app", null, null, true, helper).replace("2>&1; else ", "2>&1 & else "));
  const legacy = compile("Legacy", buildLaunchAppleScript("/d", "/x/apps/Claude w.app", null, null, true));
  assert.equal(launcherWaitsForHelper(current), true);
  assert.equal(launcherWaitsForHelper(old), false);
  assert.equal(launcherWaitsForHelper(legacy), undefined, "no helper, nothing to wait for");
});

test("unfinishedRefresh and refreshLeftovers: what a cut-off update leaves for doctor", async () => {
  const { unfinishedRefresh, refreshLeftovers } = await import("../src/launchhelper.js");
  const e = (label, message) => ({ at: 0, label, level: "INFO", message });
  assert.equal(unfinishedRefresh("Claude W", [e("Claude W", "updating the copy from 1 to 2")]).message, "updating the copy from 1 to 2");
  assert.equal(unfinishedRefresh("Claude W", [e("Claude W", "updating the copy from 1 to 2"), e("Claude W", "updated the copy from 1 to 2")]), null);
  assert.equal(unfinishedRefresh("Claude W", [e("Claude W", "updating the copy from 1 to 2"), e("Claude W", "could not update the copy from 1 to 2: x")]), null);
  assert.equal(unfinishedRefresh("Claude W", [e("Claude X", "updating the copy from 1 to 2")]), null, "per launcher");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-left-"));
  const clone = path.join(root, "Claude w.app");
  fs.mkdirSync(clone + ".refreshing", { recursive: true });
  assert.deepEqual(refreshLeftovers(clone), [clone + ".refreshing"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("launch helper: the click after a cut-off update recovers, opens, and the next one updates", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-recover-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "launch.js");
  fs.writeFileSync(helper, HELPER_JS);
  const logFile = path.join(root, "launch.log");
  const fakeApp = (dir, version) => {
    fs.mkdirSync(path.join(dir, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  };
  const source = path.join(root, "Source.app");
  fakeApp(source, "2.0.0");
  const clone = path.join(root, "Claude w.app");
  // The worst cut: between the two moves. The copy is not at its own path,
  // the previous one is beside it, and a half-made new one too.
  fakeApp(clone + ".previous", "1.0.0");
  fs.mkdirSync(clone + ".refreshing", { recursive: true });

  const click = () => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", helper, clone, source, "", path.join(root, "data"), "Claude W", "-a", clone],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: logFile } }).trim();

  assert.equal(click(), "opened");
  assert.equal(fs.existsSync(path.join(clone, "Contents", "Info.plist")), true, "the copy is back at its path");
  assert.equal(fs.existsSync(clone + ".refreshing"), false);
  assert.equal(fs.existsSync(clone + ".previous"), false);
  let log = fs.readFileSync(logFile, "utf8");
  assert.match(log, /put the previous copy back/);
  assert.match(log, /opening 1\.0\.0 this time/, "this click does not retry");

  click();
  log = fs.readFileSync(logFile, "utf8");
  assert.match(log, /updating the copy from 1\.0\.0 to 2\.0\.0[\s\S]*updated the copy from 1\.0\.0 to 2\.0\.0/, "logged before and after");
  assert.match(fs.readFileSync(path.join(clone, "Contents", "Info.plist"), "utf8"), /2\.0\.0/);
});

test("buildAliasLine: custom paths stay literal when profile commands run", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-alias-security-"));
  try {
    const marker = path.join(root, "unexpected");
    const paths = [
      `${root}/$(touch ${marker})`,
      `${root}/quotes'\"\\dollar$HOME\`id\``,
      `${root}/two words`,
    ];
    for (const shell of ["bash", "zsh", "fish"]) {
      if (spawnSync(shell, ["--version"]).error?.code === "ENOENT") continue;
      for (const config of paths) {
        const gh = config + "/github";
        const line = buildAliasLine(shell, "claude-review", config, gh);
        const stub = shell === "fish"
          ? 'function claude; printf "%s\\n" "$CLAUDE_CONFIG_DIR" "$GH_CONFIG_DIR" $argv; end\n'
          : 'claude() { printf "%s\\n" "$CLAUDE_CONFIG_DIR" "$GH_CONFIG_DIR" "$@"; }\n';
        const script = (shell === "bash" ? "shopt -s expand_aliases\n" : "") +
          stub + line + '\neval \'claude-review "two words"\'\n';
        const args = shell === "fish" ? ["--no-config", "-c", script] : ["-f", "-c", script];
        const result = spawnSync(shell, args, { encoding: "utf8" });
        assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
        assert.equal(result.stdout, `${config}\n${gh}\ntwo words\n`, shell);
        assert.equal(fs.existsSync(marker), false, "path must not execute a command");
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedConfigDir: linked settings and plugin manifests become independent copies", async () => {
  const { seedConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-linked-seed-"));
  try {
    const { src, userCfg } = fakeClaudeHome(root);
    const dst = path.join(root, "new-profile");
    const files = ["settings.json", "plugins/installed_plugins.json", "plugins/known_marketplaces.json"];
    fs.writeFileSync(path.join(src, files[2]), JSON.stringify({ market: { installLocation: `${src}/plugins/cache/p/1.0.0` } }));
    for (const [i, rel] of files.entries()) {
      const file = path.join(src, rel), shared = path.join(root, `shared-${i}.json`);
      fs.renameSync(file, shared);
      fs.symlinkSync(shared, file);
    }
    const before = files.map((rel) => fs.readFileSync(path.join(src, rel), "utf8"));
    seedConfigDir(src, dst, { userConfigFile: userCfg });
    files.forEach((rel, i) => {
      assert.equal(fs.readFileSync(path.join(src, rel), "utf8"), before[i], "source must stay unchanged");
      assert.equal(fs.lstatSync(path.join(dst, rel)).isSymbolicLink(), false);
      assert.ok(fs.readFileSync(path.join(dst, rel), "utf8").includes(dst), "new copy must be rebased");
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("rebaseJsonFile: external file and parent-directory symlinks are left untouched", async () => {
  const { rebaseJsonFile } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-linked-rebase-"));
  try {
    const src = path.join(root, "source"), dst = path.join(root, "profile"), outside = path.join(root, "outside");
    for (const dir of [src, dst, outside]) fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dst, "hooks")); fs.writeFileSync(path.join(dst, "hooks/a.sh"), "fixture");
    const file = path.join(outside, "settings.json");
    const before = JSON.stringify({ hooks: `${src}/hooks/a.sh` }); fs.writeFileSync(file, before);
    fs.symlinkSync(file, path.join(dst, "settings.json"));
    fs.symlinkSync(outside, path.join(dst, "plugins"));
    for (const target of [path.join(dst, "settings.json"), path.join(dst, "plugins/settings.json")]) {
      assert.equal(rebaseJsonFile(target, src, dst), false);
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("seedDesktopMcpServers: refuses external and broken config links, allows internal links", async () => {
  const { seedDesktopMcpServers, desktopConfigFile } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-linked-mcp-"));
  try {
    const dataDir = path.join(root, "profile"); fs.mkdirSync(dataDir);
    const outside = path.join(root, "outside.json"); fs.writeFileSync(outside, "{}");
    const sourceFile = fakeDesktopSource(root, { demo: { command: "demo", env: { API_KEY: "dummy" } } });
    const config = desktopConfigFile(dataDir);
    for (const target of [outside, path.join(root, "missing.json")]) {
      fs.symlinkSync(target, config);
      const result = seedDesktopMcpServers(dataDir, { sourceFile });
      assert.equal(result.status, "foreign");
      assert.equal(result.reason, "unsafe-path");
      assert.equal(fs.readFileSync(outside, "utf8"), "{}");
      assert.equal(fs.existsSync(path.join(root, "missing.json")), false);
      fs.unlinkSync(config);
    }
    const inside = path.join(dataDir, "internal.json"); fs.writeFileSync(inside, "{}");
    fs.symlinkSync(inside, config);
    assert.equal(seedDesktopMcpServers(dataDir, { sourceFile }).status, "seeded");
    assert.equal(JSON.parse(fs.readFileSync(inside, "utf8")).mcpServers.demo.env.API_KEY, "dummy");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("flippedClaudeMdExcludes: never rewrites a settings.json linked out of the profile", async () => {
  const { flippedClaudeMdExcludes } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-flip-link-"));
  try {
    const def = path.join(root, ".claude"), prof = path.join(root, ".claude-work"), shared = path.join(root, "shared");
    for (const d of [def, prof, shared]) { fs.mkdirSync(d); fs.writeFileSync(path.join(d, "CLAUDE.md"), "x"); }
    // Settings shared between profiles through a link: the #10 restore must
    // leave the shared file alone rather than rewrite it for every profile.
    const target = path.join(shared, "settings.json");
    const before = JSON.stringify({ claudeMdExcludes: [path.join(prof, "CLAUDE.md")] });
    fs.writeFileSync(target, before);
    fs.symlinkSync(target, path.join(prof, "settings.json"));
    assert.deepEqual(flippedClaudeMdExcludes(path.join(prof, "settings.json"), prof, def, { apply: true }), []);
    assert.equal(fs.readFileSync(target, "utf8"), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("copyExtension: refuses an extensions folder linked out of the target profile", async () => {
  const { copyExtension } = await import("../src/commands/extensions.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-ext-link-"));
  try {
    const src = path.join(root, "src-ext");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "manifest.json"), "{}");
    const settings = path.join(root, "src-settings.json");
    fs.writeFileSync(settings, JSON.stringify({ apiKey: "dummy" }));
    const ext = { id: "demo", folderPath: src, settingsPath: settings, hasSettings: true };
    const target = path.join(root, "Claude-WORK");
    const outside = path.join(root, "outside");
    fs.mkdirSync(target);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(target, "Claude Extensions Settings"));
    assert.throws(() => copyExtension(ext, target), /resolves outside the profile/);
    assert.deepEqual(fs.readdirSync(outside), [], "nothing written through the link");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("ensureConfigDir: new empty profiles are private even with a permissive umask", async () => {
  const { ensureConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-private-profile-"));
  const previous = process.umask(0);
  try {
    const dst = path.join(root, "profile");
    ensureConfigDir(dst);
    assert.equal(fs.statSync(dst).mode & 0o777, 0o700);
  } finally {
    process.umask(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedConfigDir: copied MCP credentials and the new profile are owner-only", async () => {
  const { seedConfigDir } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-private-seed-"));
  const previous = process.umask(0);
  try {
    const { src, userCfg } = fakeClaudeHome(root);
    const servers = { github: { command: "demo", env: { GITHUB_TOKEN: "dummy-personal-token" } } };
    fs.writeFileSync(userCfg, JSON.stringify({ mcpServers: servers }));
    const dst = path.join(root, "profile");
    seedConfigDir(src, dst, { userConfigFile: userCfg });
    assert.equal(fs.statSync(dst).mode & 0o777, 0o700);
    const file = path.join(dst, ".claude.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, servers,
      "intentional credential copying must still work");
  } finally {
    process.umask(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #14 - launchers named "staged"
// ---------------------------------------------------------------------------

test("compileApp: a new launcher is named after itself, not \"staged\"", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { compileApp, getBundleName } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-name-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appPath = path.join(root, "Claude WORK.app");
  compileApp({ name: "work", dataDir: path.join(root, "d"), appPath, claudeAppPath: "/Applications/Claude.app" });
  // Raycast, Alfred and the app switcher show this, so "staged" (the temporary
  // folder it used to be compiled in) leaked straight into them.
  assert.equal(getBundleName(appPath), "Claude WORK");
});

test("getBundleName and setBundleName: rename a launcher left as \"staged\", spaces and all", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("plutil is macOS only");
    return;
  }
  const { getBundleName, setBundleName, STAGED_LAUNCHER_NAME } = await import("../src/desktop.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-name-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "Claude Client Acme.app");
  fs.mkdirSync(path.join(app, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>staged</string></dict></plist>`);
  assert.equal(getBundleName(app), STAGED_LAUNCHER_NAME);
  assert.equal(setBundleName(app, "Claude Client Acme"), true);
  assert.equal(getBundleName(app), "Claude Client Acme");
  assert.equal(getBundleName(path.join(root, "missing.app")), null);
});

// #21: a profile's alias lives in the rc file recorded when it was added.
// Run from a session whose $SHELL is different (a Claude Code session set up
// with bash, say), status and doctor used to look in that shell's file and
// report every alias missing.

test("status and doctor look for each alias in the rc file the profile recorded, whatever $SHELL says", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-rc-"));
  const home = path.join(root, "home");
  const cfg = path.join(root, "config");
  const work = path.join(home, ".claude-work");
  fs.mkdirSync(work, { recursive: true });
  const zshrc = path.join(home, ".zshrc");
  fs.writeFileSync(zshrc, [
    "# >>> claude-multiprofile >>>",
    `alias claude-work='CLAUDE_CONFIG_DIR="${work}" claude'`,
    "# <<< claude-multiprofile <<<",
    "",
  ].join("\n"));
  fs.mkdirSync(path.join(cfg, "claude-multiprofile"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "claude-multiprofile", "profiles.json"), JSON.stringify({
    version: 1,
    profiles: [{ name: "work", type: "code", desktop: null, code: { configDir: work, aliasName: "claude-work", shell: "zsh", rcPath: zshrc } }],
  }));
  const run = (...args) => {
    try {
      return execFileSync(process.execPath, [path.resolve("bin/claude-multiprofile.js"), ...args], {
        encoding: "utf8",
        env: { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, SHELL: "/bin/bash", NO_COLOR: "1" },
        timeout: 60_000,
      });
    } catch (e) {
      // doctor exits non-zero on unrelated findings in a bare sandbox.
      return String(e.stdout || "");
    }
  };

  const status = run("status");
  assert.match(status, /✓ Shell alias "claude-work" in ~\/\.zshrc/);
  const doctor = run("doctor");
  assert.match(doctor, /✓ Alias "claude-work" present in ~\/\.zshrc/);
  assert.doesNotMatch(doctor, /missing from/);

  fs.rmSync(root, { recursive: true, force: true });
});

test("profileShell prefers what the profile recorded, and falls back to $SHELL for older entries", async () => {
  const { profileShell } = await import("../src/code.js");
  assert.deepEqual(profileShell({ code: { shell: "zsh", rcPath: "/x/.zshrc" } }), { shell: "zsh", rcPath: "/x/.zshrc" });
  assert.deepEqual(profileShell({ code: { shell: "fish" } }), { shell: "fish", rcPath: rcPathForShell("fish") });
  const saved = process.env.SHELL;
  process.env.SHELL = "/bin/bash";
  try {
    assert.deepEqual(profileShell({ code: {} }), { shell: "bash", rcPath: rcPathForShell("bash") });
  } finally {
    if (saved === undefined) delete process.env.SHELL; else process.env.SHELL = saved;
  }
});

test("withoutClaudePrefix: a name that would double the Claude the tool adds (#24)", async () => {
  const { withoutClaudePrefix } = await import("../src/commands/add.js");
  assert.equal(withoutClaudePrefix("claude-qpg"), "qpg");
  assert.equal(withoutClaudePrefix("claude--work"), "work");
  assert.equal(withoutClaudePrefix("claude"), null, "nothing left to keep");
  assert.equal(withoutClaudePrefix("claudette"), null, "only the word itself");
  assert.equal(withoutClaudePrefix("work"), null);
});

// ---------------------------------------------------------------------------
// Paths in commands the user pastes: a quoted ~ does not expand
// ---------------------------------------------------------------------------

test("printLaunchHints: the Desktop command pastes without a quoted tilde", async (t) => {
  const { printLaunchHints } = await import("../src/util.js");
  const appPath = path.join(os.homedir(), "Applications", "Claude WORK.app");
  const lines = [];
  const real = console.log;
  console.log = (s) => lines.push(String(s));
  t.after(() => { console.log = real; });

  printLaunchHints({ name: "work", code: null, desktop: { appPath } });
  const out = lines.join("\n");

  assert.ok(out.includes(`open "${appPath}"`), "the absolute path is what gets pasted");
  assert.ok(!out.includes('"~/'), "zsh and bash expand ~ only when it is unquoted");
});

test("no emitted shell command quotes a tildified path", () => {
  // `open "~/Applications/X.app"` looks for a folder literally named "~",
  // because the shell expands a tilde only when it is unquoted. Every path
  // that goes into a command the user is told to paste stays absolute.
  const src = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src");
  const offenders = [];
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { scan(file); continue; }
      if (!file.endsWith(".js")) continue;
      fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        if (/["']\$\{tildify\(/.test(line)) offenders.push(`${path.relative(src, file)}:${i + 1}`);
      });
    }
  };
  scan(src);
  assert.deepEqual(offenders, []);
});

// #32: `add` built the Desktop launcher without GH_CONFIG_DIR, because the
// launcher is built before setupCode decides the GitHub CLI folder.

test("launcherDirsFor: a new Code half with its own gh login hands GH_CONFIG_DIR to the launcher (#32)", async () => {
  const { launcherDirsFor } = await import("../src/commands/add.js");
  const { defaultGhConfigDirFor } = await import("../src/code.js");
  const cfg = path.join(os.tmpdir(), ".claude-work");
  // Answers for a Code half about to be created.
  assert.deepEqual(launcherDirsFor({ configDir: cfg, isolateGh: true }), {
    codeConfigDir: cfg,
    ghConfigDir: defaultGhConfigDirFor(cfg),
  });
  assert.deepEqual(launcherDirsFor({ configDir: cfg, isolateGh: false }), { codeConfigDir: cfg, ghConfigDir: undefined });
  // A registry entry that already exists keeps the folder it recorded.
  assert.deepEqual(launcherDirsFor({ configDir: cfg, ghConfigDir: "/x/gh" }), { codeConfigDir: cfg, ghConfigDir: "/x/gh" });
  assert.deepEqual(launcherDirsFor({ configDir: cfg, ghConfigDir: null }), { codeConfigDir: cfg, ghConfigDir: undefined });
  // No Code half: the launcher exports neither.
  assert.deepEqual(launcherDirsFor(null), { codeConfigDir: undefined, ghConfigDir: undefined });
  assert.deepEqual(launcherDirsFor(undefined), { codeConfigDir: undefined, ghConfigDir: undefined });
});

test("launcherDirsFor: a launcher built from it exports what doctor checks for (#32)", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { launcherDirsFor } = await import("../src/commands/add.js");
  const { compileApp, launcherCodeConfigDir, launcherGhConfigDir } = await import("../src/desktop.js");
  const { defaultGhConfigDirFor } = await import("../src/code.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-gh-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = path.join(root, ".claude-work");
  const appPath = path.join(root, "Claude WORK.app");
  compileApp({
    name: "work",
    dataDir: path.join(root, "data"),
    appPath,
    claudeAppPath: "/Applications/Claude.app", // only embedded, not resolved
    ...launcherDirsFor({ configDir: cfg, isolateGh: true }),
  });
  assert.equal(launcherCodeConfigDir(appPath), cfg);
  // The same comparison doctor's GitHub CLI check makes against the registry,
  // where setupCode records defaultGhConfigDirFor(configDir).
  assert.equal(launcherGhConfigDir(appPath), defaultGhConfigDirFor(cfg));
});

test("add: both places that build a new Desktop launcher pass the Code half through launcherDirsFor (#32)", () => {
  const src = fs.readFileSync(path.resolve("src/commands/add.js"), "utf8");
  const calls = src.split("setupDesktop({").slice(1).map((rest) => rest.slice(0, rest.indexOf("});")));
  assert.equal(calls.length, 2, "add builds a new launcher in two places");
  for (const body of calls) {
    assert.match(body, /\.\.\.launcherDirsFor\(/, "each passes both folders, not only the Code config dir");
  }
});

// ---- color command ----------------------------------------------------------

test("color: parseColor accepts none and the eight colours, nothing else", async () => {
  const { parseColor, COLOR_NAMES } = await import("../src/commands/color.js");
  assert.equal(parseColor("none"), null);
  assert.equal(parseColor("blue"), "blue");
  assert.equal(parseColor(" Teal "), "teal", "case and spaces are forgiven");
  assert.equal(parseColor("grey"), undefined);
  assert.equal(parseColor(""), undefined);
  assert.equal(parseColor("toString"), undefined, "not fooled by Object.prototype");
  assert.deepEqual(COLOR_NAMES, ["none", "orange", "red", "yellow", "green", "teal", "blue", "purple", "pink"]);
});

test("color: withColor changes desktop.color and nothing else", async () => {
  const { withColor } = await import("../src/commands/color.js");
  const p = {
    name: "work",
    desktop: { dataDir: "/d", appPath: "/a.app", claudeAppPath: "/C.app", color: "red", selfUpdate: true },
    code: { configDir: "/c", aliasName: "claude-work", ghConfigDir: "/c/gh" },
  };
  const blue = withColor(p, "blue");
  assert.deepEqual(blue, { ...p, desktop: { ...p.desktop, color: "blue" } });
  assert.equal(p.desktop.color, "red", "the original is not mutated");
  assert.equal(withColor(p, null).desktop.color, null);
});

test("color: the recompiled launcher carries the new hue, and none carries no hue", async () => {
  const { withColor } = await import("../src/commands/color.js");
  const { helperSpecFor } = await import("../src/launchhelper.js");
  const { buildLaunchAppleScript } = await import("../src/desktop.js");
  const { COLORS } = await import("../src/appclone.js");
  const p = { name: "work", desktop: { dataDir: "/d", appPath: "/Claude WORK.app", claudeAppPath: "/Applications/Claude.app", color: "red" } };
  const scriptFor = (color) => {
    const d = withColor(p, color).desktop;
    const helper = helperSpecFor({ sourceAppPath: d.claudeAppPath, color: d.color, appPath: d.appPath });
    return { helper, script: buildLaunchAppleScript(d.dataDir, "/clones/Claude work.app", null, null, true, helper) };
  };
  const blue = scriptFor("blue");
  assert.equal(blue.helper.hue, String(COLORS.blue));
  assert.ok(blue.script.includes(`'${COLORS.blue}'`), "the hue is passed to the helper");
  assert.ok(!blue.script.includes(`'${COLORS.red}'`), "the old hue is gone");
  assert.equal(scriptFor(null).helper.hue, "", "no colour, no re-tint after updates");
});

test("cli: color and colour both reach the color command", () => {
  const src = fs.readFileSync(path.resolve("src/cli.js"), "utf8");
  const handlers = src.slice(src.indexOf("const handlers = {"), src.indexOf("};", src.indexOf("const handlers = {")));
  assert.match(handlers, /\bcolor\b/);
  assert.match(handlers, /colour: color/);
  assert.match(src, /color \[name\] \[colour\]/, "listed in the help");
});

// A real tint and a real removal, on a bundle carrying an .icns every Mac has,
// so this runs on CI without Claude.app installed.
function fakeBundle(root, name) {
  const app = path.join(root, `${name}.app`);
  fs.mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
  fs.copyFileSync(
    "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns",
    path.join(app, "Contents", "Resources", "icon.icns")
  );
  return app;
}

test("color: applyColor sets a custom icon and removeCustomIcon takes it off again", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CoreImage and NSWorkspace are macOS only");
    return;
  }
  const { applyColor, removeCustomIcon, hasCustomIcon } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-color-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = fakeBundle(root, "Tint");
  assert.equal(hasCustomIcon(app), false);
  applyColor(app, app, "blue");
  assert.equal(hasCustomIcon(app), true, "tinted");
  applyColor(app, app, "green");
  assert.equal(hasCustomIcon(app), true, "re-tinted over the old colour");
  removeCustomIcon(app);
  assert.equal(hasCustomIcon(app), false, "back to the bundle's own icon");
  assert.equal(fs.existsSync(path.join(app, "Icon\r")), false, "the icon file is gone too");
  removeCustomIcon(app); // already plain: harmless
});

test("color: recompiling a tinted launcher in place keeps its bundle and its colour", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { compileApp } = await import("../src/desktop.js");
  const { applyColor, hasCustomIcon } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-color-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const icons = fakeBundle(root, "Icons");
  const appPath = path.join(root, "Claude WORK.app");
  const args = { name: "work", dataDir: path.join(root, "data"), appPath, claudeAppPath: "/Applications/Claude.app" };
  compileApp(args);
  applyColor(appPath, icons, "blue");
  const inode = fs.statSync(appPath).ino;
  compileApp(args);
  assert.equal(fs.statSync(appPath).ino, inode, "same bundle directory, so the Dock pin survives");
  assert.equal(hasCustomIcon(appPath), true, "the colour survives the recompile");
});

// ---------------------------------------------------------------------------
// dock.js - a tile that opens the copy instead of the launcher
// ---------------------------------------------------------------------------

test("repointDockTiles: the copy's tile opens the launcher, in place, and every other tile is untouched", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("the Dock is macOS only");
    return;
  }
  const { repointDockTiles, dockPinnedPaths } = await import("../src/dock.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-dock-"));
  // A scratch settings domain: the real Dock is never read or written.
  const domain = `com.claude-multiprofile.test.${process.pid}`;
  t.after(() => {
    try { execFileSync("defaults", ["delete", domain], { stdio: "ignore" }); } catch { /* never written */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const copy = "/Users/o'brien/Library/Application Support/claude-multiprofile/apps/Claude work.app";
  const launcher = "/Users/o'brien/Applications/Claude WORK.app";
  const tile = (p) =>
    `<dict><key>GUID</key><integer>7</integer><key>tile-data</key><dict><key>book</key><data>Ym9vaw==</data>` +
    `<key>file-data</key><dict><key>_CFURLString</key><string>file://${encodeURI(p)}/</string><key>_CFURLStringType</key><integer>15</integer></dict>` +
    `</dict><key>tile-type</key><string>file-tile</string></dict>`;
  const load = (paths) => {
    const f = path.join(root, "in.plist");
    fs.writeFileSync(f, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>persistent-apps</key><array>${paths.map(tile).join("")}</array></dict></plist>`);
    execFileSync("defaults", ["import", domain, f]);
  };
  const xml = () => execFileSync("defaults", ["export", domain, "-"], { encoding: "utf8" });
  const backup = path.join(root, "cfg", "backup.plist");
  const opts = { domain, backup, restart: false };

  load(["/Applications/Claude.app", copy, "/Applications/Notes.app"]);
  assert.equal(repointDockTiles([{ copy, launcher }], opts), 1);
  assert.deepEqual(dockPinnedPaths(domain), ["/Applications/Claude.app", launcher, "/Applications/Notes.app"]);
  // The bookmark to the copy went with the old tile; the other two kept theirs.
  assert.equal(xml().match(/<key>book<\/key>/g).length, 2);
  assert.ok(fs.existsSync(backup), "the Dock as it was is saved");

  // Nothing to do: nothing written, and the backup is not replaced.
  fs.writeFileSync(backup, "kept");
  assert.equal(repointDockTiles([{ copy, launcher }], opts), 0);
  assert.equal(fs.readFileSync(backup, "utf8"), "kept");

  // Two profiles in one call, so one backup covers both.
  const second = { copy: copy.replace("work", "client"), launcher: launcher.replace("WORK", "CLIENT") };
  load([copy, "/Applications/Notes.app", second.copy]);
  assert.equal(repointDockTiles([{ copy, launcher }, second], opts), 2);
  assert.deepEqual(dockPinnedPaths(domain), [launcher, "/Applications/Notes.app", second.launcher]);
  const saved = fs.readFileSync(backup).toString("latin1");
  assert.ok(saved.includes("Claude%20work.app") && saved.includes("Claude%20client.app"));

  // Both pinned: the copy's tile goes, the launcher is not pinned twice.
  load([launcher, copy]);
  assert.equal(repointDockTiles([{ copy, launcher }], opts), 1);
  assert.deepEqual(dockPinnedPaths(domain), [launcher]);
});

test("launch helper: puts back a colour that a self-update removed, though the version is current", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { hasCustomIcon } = await import("../src/appclone.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "launch.js");
  fs.writeFileSync(helper, HELPER_JS);
  const clone = fakeBundle(root, "Copy");
  fs.writeFileSync(path.join(clone, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.0</string></dict></plist>`);
  const inode = fs.statSync(clone).ino;
  const logFile = path.join(root, "launch.log");
  // `open -Ra` only looks the app up, so nothing is launched.
  const click = (hue) =>
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", helper, clone, clone, hue, path.join(root, "data"), "Claude T", "-Ra", clone], {
      encoding: "utf8",
      env: { ...process.env, CMP_LAUNCH_LOG: logFile },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  assert.equal(click(""), "opened");
  assert.equal(hasCustomIcon(clone), false, "a profile without a colour gets none");
  assert.equal(click("210"), "opened");
  assert.equal(hasCustomIcon(clone), true);
  // Swapped, not edited: macOS refuses edits inside a copy that updated itself.
  assert.notEqual(fs.statSync(clone).ino, inode);
  assert.deepEqual(fs.readdirSync(root).filter((f) => /refreshing|previous/.test(f)), []);
  assert.equal(click("210"), "opened");
  assert.equal(fs.readFileSync(logFile, "utf8").match(/put the colour back/g).length, 1, "only when it is missing");
});

test("repaintClone: tints a fresh copy and swaps it in, leaving nothing behind", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CoreImage and NSWorkspace are macOS only");
    return;
  }
  const { repaintClone, hasCustomIcon } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = fakeBundle(root, "Copy");
  const inode = fs.statSync(clone).ino;
  assert.equal(repaintClone(clone, "blue"), "done");
  assert.equal(hasCustomIcon(clone), true);
  assert.notEqual(fs.statSync(clone).ino, inode);
  assert.deepEqual(fs.readdirSync(root), ["Copy.app"]);
});

// Stands in for App Management: nothing may be created inside the bundle, but
// the bundle itself can still be moved and copied.
async function protect(app) {
  const { execFileSync } = await import("node:child_process");
  execFileSync("/bin/chmod", ["+a", "everyone deny add_file", app]);
}

test("repaintClone: changes and removes the colour of a copy macOS will not let us edit", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CoreImage and NSWorkspace are macOS only");
    return;
  }
  const { repaintClone, applyColor, hasCustomIcon } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-protected-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = fakeBundle(root, "Copy");
  await protect(clone);
  assert.throws(() => applyColor(clone, clone, "teal"), /set-failed/, "in place is refused, as on a real copy");
  assert.equal(repaintClone(clone, "teal"), "done");
  assert.equal(hasCustomIcon(clone), true);
  await protect(clone);
  assert.equal(repaintClone(clone, null), "done");
  assert.equal(hasCustomIcon(clone), false);
});

test("launch helper: applies a colour asked for while the copy was open, and one taken off", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { hasCustomIcon, pendingColorPath } = await import("../src/appclone.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "launch.js");
  fs.writeFileSync(helper, HELPER_JS);
  const clone = fakeBundle(root, "Copy");
  fs.writeFileSync(path.join(clone, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.0</string></dict></plist>`);
  const click = (hue) =>
    execFileSync("/usr/bin/osascript", ["-l", "JavaScript", helper, clone, clone, hue, path.join(root, "data"), "Claude T", "-Ra", clone], {
      env: { ...process.env, CMP_LAUNCH_LOG: path.join(root, "launch.log") }, stdio: ["ignore", "pipe", "ignore"],
    });
  const icon = () => execFileSync("/usr/bin/xattr", ["-px", "com.apple.ResourceFork", path.join(clone, "Icon\r")], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  click("210");
  const blue = icon();
  click("160");
  assert.equal(icon(), blue, "an icon that is there is left alone unless a change was asked for");
  await protect(clone);
  fs.writeFileSync(pendingColorPath(clone), "");
  click("160");
  assert.notEqual(icon(), blue);
  assert.equal(fs.existsSync(pendingColorPath(clone)), false);
  fs.writeFileSync(pendingColorPath(clone), "");
  click("");
  assert.equal(hasCustomIcon(clone), false);
});

test("shownColor: names the colour an app really shows, for all eight", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CoreImage and NSWorkspace are macOS only");
    return;
  }
  const { applyColor, shownColor, COLORS } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-shown-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = fakeBundle(root, "Copy");
  // A coloured icon: hue means nothing on the grey generic one.
  fs.copyFileSync("/System/Library/CoreServices/Finder.app/Contents/Resources/Finder.icns",
    path.join(app, "Contents", "Resources", "icon.icns"));
  assert.equal(shownColor(app), null, "no custom icon, nothing to name");
  for (const c of Object.keys(COLORS)) {
    applyColor(app, app, c);
    assert.equal(shownColor(app), c);
  }
});

test("launcherHue: reads back the colour a launcher will paint with", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osacompile is macOS only");
    return;
  }
  const { buildLaunchAppleScript, launcherHue } = await import("../src/desktop.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-hue-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const hue of ["160", ""]) {
    const helper = { path: "/Users/x/Library/Application Support/claude-multiprofile/bin/launch.js", source: "/Applications/Claude.app", hue, label: "Claude W" };
    const src = path.join(root, "l.applescript");
    const app = path.join(root, `L${hue}.app`);
    fs.writeFileSync(src, buildLaunchAppleScript("/d", "/x/Claude w.app", null, null, true, helper));
    execFileSync("/usr/bin/osacompile", ["-o", app, src], { stdio: "pipe" });
    assert.equal(launcherHue(app), hue);
  }
});

test("doctor: finds a copy or launcher in another colour than the one set, --fix corrects it, and a pasted icon is left alone", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("compiles real launchers with osacompile");
    return;
  }
  const { applyColor, hasCustomIcon, shownColor, COLORS } = await import("../src/appclone.js");
  const { launcherHue } = await import("../src/desktop.js");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-doccolor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cfg = path.join(root, "config");
  const appSupport = path.join(home, "Library", "Application Support");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, NO_COLOR: "1" };
  const claude = (dir, version) => {
    fs.mkdirSync(path.join(dir, "Contents", "Resources"), { recursive: true });
    fs.copyFileSync("/System/Library/CoreServices/Finder.app/Contents/Resources/Finder.icns", path.join(dir, "Contents", "Resources", "icon.icns"));
    fs.writeFileSync(path.join(dir, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  };
  const source = path.join(root, "Source.app");
  claude(source, "2.0.0");
  // The user's own picture, as pasted in Get Info (README).
  const pasted = fs.readdirSync("/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources").includes("ToolbarCustomizeIcon.icns")
    ? "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/ToolbarCustomizeIcon.icns"
    : "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericFolderIcon.icns";
  const paste = (app) => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
    "ObjC.import('AppKit'); function run(a) { return $.NSWorkspace.sharedWorkspace.setIconForFileOptions($.NSImage.alloc.initWithContentsOfFile(a[0]), a[1], 0) }", pasted, app]);

  const profiles = [];
  // set: the saved colour. copy, icon: what each really shows. hue: what the
  // launcher was compiled with.
  const add = (name, { set, copy = set, hue = set, icon = hue, version = "2.0.0" }) => {
    const clone = path.join(appSupport, "claude-multiprofile", "apps", `Claude ${name}.app`);
    claude(clone, version);
    const dataDir = path.join(appSupport, `Claude-${name.toUpperCase()}`);
    fs.mkdirSync(dataDir, { recursive: true });
    const appPath = path.join(home, "Applications", `Claude ${name.toUpperCase()}.app`);
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { compileApp } from ${JSON.stringify(path.resolve("src/desktop.js"))};
      compileApp(${JSON.stringify({ name, dataDir, appPath, claudeAppPath: clone, dedicatedBundle: true, sourceAppPath: source, color: hue })});
    `], { env });
    for (const [app, colour] of [[clone, copy], [appPath, icon]]) {
      if (colour === "pasted") paste(app);
      else if (colour) applyColor(app, clone, colour);
    }
    profiles.push({ name, type: "desktop", code: null, desktop: { dataDir, appPath, claudeAppPath: source, color: set } });
    return { clone, appPath };
  };
  const copy = add("copy", { set: "teal", copy: "pink" });
  const plain = add("plain", { set: null, copy: "pink" });
  const launcher = add("launcher", { set: "teal", hue: "pink" });
  const behind = add("behind", { set: "teal", hue: "pink", version: "1.0.0" });
  const pastedOn = add("pasted", { set: null, icon: "pasted" });
  const pastedHue = add("pastedhue", { set: "teal", hue: "pink", icon: "pasted" });
  fs.mkdirSync(path.join(cfg, "claude-multiprofile"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "claude-multiprofile", "profiles.json"), JSON.stringify({ version: 1, profiles }));

  const doctor = (...args) => {
    // It exits non-zero on unrelated findings in a bare sandbox.
    const out = spawnSync(process.execPath, [path.resolve("bin/claude-multiprofile.js"), "doctor", ...args], { encoding: "utf8", env, timeout: 120_000 }).stdout;
    return out.slice(out.indexOf("Per-profile Claude copies"), out.indexOf("Profile updates"));
  };

  const found = doctor();
  assert.match(found, /⚠ copy: set to teal, but its copy of Claude is still pink/);
  assert.match(found, /⚠ plain: set to no colour, but its copy of Claude is still pink/);
  assert.match(found, /⚠ launcher: set to teal, but its launcher still has another colour/);
  assert.match(found, /⚠ behind: set to teal, but its launcher/, "checked before the launcher repaints the copy with it");
  assert.doesNotMatch(found, /⚠ pasted:/, "your own icon is not a wrong colour");
  assert.equal(shownColor(copy.clone), "pink", "without --fix nothing changes");
  assert.equal(launcherHue(launcher.appPath), String(COLORS.pink));

  const ownIcon = (app) => fs.readFileSync(path.join(app, "Icon\r", "..namedfork", "rsrc"));
  const before = [pastedOn, pastedHue].map((p) => ownIcon(p.appPath));
  doctor("--fix");
  assert.equal(shownColor(copy.clone), "teal");
  assert.equal(hasCustomIcon(plain.clone), false);
  for (const p of [launcher, behind]) {
    assert.equal(launcherHue(p.appPath), String(COLORS.teal));
    assert.equal(shownColor(p.appPath, p.clone), "teal");
  }
  assert.equal(launcherHue(pastedHue.appPath), String(COLORS.teal));
  [pastedOn, pastedHue].forEach((p, i) => assert.ok(before[i].equals(ownIcon(p.appPath)), "a pasted icon stays"));
  assert.doesNotMatch(doctor(), /⚠/, "nothing left to report");
});

// ---------------------------------------------------------------------------
// #34 - the background updater
// ---------------------------------------------------------------------------
//
// The sweep is the launch helper run with --sweep, so these drive the real
// helper under osascript against stand-in apps, the same way the launcher
// tests above do. Nothing here touches the real launchd: launchctl is
// injected.

test("updater: watch paths are each profile's Claude.app and its Info.plist, once each", async () => {
  const { watchPathsFor } = await import("../src/updater.js");
  const profiles = [
    { name: "a", desktop: { claudeAppPath: "/Applications/Claude.app" } },
    { name: "b", desktop: { claudeAppPath: "/Applications/Claude.app" } },
    { name: "c", desktop: { claudeAppPath: "/Users/x/Applications/Claude.app" } },
    { name: "code-only", code: { configDir: "/c" }, desktop: null },
  ];
  assert.deepEqual(watchPathsFor(profiles), [
    "/Applications/Claude.app",
    "/Applications/Claude.app/Contents/Info.plist",
    "/Users/x/Applications/Claude.app",
    "/Users/x/Applications/Claude.app/Contents/Info.plist",
  ]);
  // No Desktop profile yet: watch the installed Claude, so adding one later
  // does not leave the agent watching nothing.
  assert.deepEqual(watchPathsFor([], "/Applications/Claude.app"), [
    "/Applications/Claude.app",
    "/Applications/Claude.app/Contents/Info.plist",
  ]);
  assert.deepEqual(watchPathsFor([]), []);
});

test("updater: the LaunchAgent runs the helper's sweep, and its paths survive XML", async (t) => {
  const { buildAgentPlist, sweepArguments, AGENT_LABEL, CHECK_INTERVAL_SECONDS } = await import("../src/updater.js");
  const args = sweepArguments({
    helperPath: "/Users/o'brien & co/launch.js",
    registryPath: "/Users/x/.config/claude-multiprofile/profiles.json",
    clonesDir: "/Users/x/apps <copies>",
    statusPath: "/Users/x/status.json",
  });
  assert.deepEqual(args.slice(0, 5), ["/usr/bin/osascript", "-l", "JavaScript", "/Users/o'brien & co/launch.js", "--sweep"]);
  const xml = buildAgentPlist({ programArguments: args, watchPaths: ["/Applications/Claude.app"] });
  assert.match(xml, new RegExp(`<string>${AGENT_LABEL.replace(/\./g, "\\.")}</string>`));
  assert.match(xml, /o'brien &amp; co/, "ampersands escaped");
  assert.match(xml, /apps &lt;copies&gt;/, "angle brackets escaped");
  assert.match(xml, new RegExp(`<integer>${CHECK_INTERVAL_SECONDS}</integer>`), "a periodic fallback");
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/, "runs at login, which recovers after a restart");
  assert.match(xml, /<string>Background<\/string>/);
  assert.doesNotMatch(buildAgentPlist({ programArguments: args }), /WatchPaths/, "no empty WatchPaths");

  if (process.platform !== "darwin") {
    t.skip("plutil is macOS only");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-agent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "agent.plist");
  fs.writeFileSync(file, xml);
  execFileSync("/usr/bin/plutil", ["-lint", file], { stdio: "pipe" });
  const json = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
  assert.deepEqual(json.ProgramArguments, args, "launchd reads back exactly the arguments written");
  assert.deepEqual(json.WatchPaths, ["/Applications/Claude.app"]);
});

test("updater: on, off and state go through launchctl and the plist, and nothing else", async () => {
  const { installAgent, uninstallAgent, agentState, AGENT_LABEL } = await import("../src/updater.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-agent-"));
  const plistPath = path.join(root, "LaunchAgents", `${AGENT_LABEL}.plist`);
  const statusPath = path.join(root, "status.json");
  const calls = [];
  let loaded = false;
  const launchctl = (args) => {
    calls.push(args[0]);
    if (args[0] === "bootout") { const was = loaded; loaded = false; return { status: was ? 0 : 3, stdout: "", stderr: "" }; }
    if (args[0] === "bootstrap") { loaded = true; return { status: 0, stdout: "", stderr: "" }; }
    if (args[0] === "print") return { status: loaded ? 0 : 113, stdout: "", stderr: "" };
    throw new Error(`unexpected launchctl ${args[0]}`);
  };
  let helperWrites = 0;
  const writeHelper = () => { helperWrites++; };

  assert.deepEqual(agentState({ plistPath, launchctl, expected: "v1" }), { installed: false, loaded: false, current: false });
  assert.deepEqual(calls, [], "an agent that is not installed is not asked about");

  const clonesDir = path.join(root, "apps");
  installAgent({ plistPath, launchctl, writeHelper, content: "v1", clonesDir });
  assert.equal(helperWrites, 1, "the helper it runs is put in place first");
  assert.deepEqual(calls, ["bootout", "print", "bootstrap"], "unloaded first, so turning it on twice works");
  assert.equal(fs.readFileSync(plistPath, "utf8"), "v1");
  assert.equal(fs.readdirSync(path.dirname(plistPath)).length, 1, "no temp file left beside it");
  assert.deepEqual(agentState({ plistPath, launchctl, expected: "v1" }), { installed: true, loaded: true, current: true });
  assert.equal(agentState({ plistPath, launchctl, expected: "v2" }).current, false, "a different definition is drift");

  installAgent({ plistPath, launchctl, writeHelper, content: "v2", clonesDir });
  assert.equal(fs.readFileSync(plistPath, "utf8"), "v2", "on again replaces the definition");

  // launchd refusing it is an error, not a silent success.
  assert.throws(
    () => installAgent({ plistPath, writeHelper, content: "v3", clonesDir, sleep: () => {}, unloadTimeoutMs: 0, launchctl: (a) => (a[0] === "bootstrap" ? { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" } : { status: a[0] === "print" ? 113 : 0 }) }),
    /could not load[\s\S]*Input\/output error/
  );

  fs.writeFileSync(statusPath, "{}");
  calls.length = 0;
  assert.equal(uninstallAgent({ plistPath, statusPath, launchctl, clonesDir }), true);
  assert.deepEqual(calls, ["bootout"]);
  assert.equal(fs.existsSync(plistPath), false);
  assert.equal(fs.existsSync(statusPath), false, "its status goes with it");
  assert.equal(uninstallAgent({ plistPath, statusPath, launchctl, clonesDir }), false, "off twice is harmless");
  fs.rmSync(root, { recursive: true, force: true });
});

test("updater: each sweep outcome reads as a sentence", async () => {
  const { describeSweepEntry, relativeTime } = await import("../src/updater.js");
  const now = Date.parse("2026-12-16T12:00:00Z");
  assert.equal(relativeTime("2026-12-16T11:59:50Z", now), "just now");
  assert.equal(relativeTime("2026-12-16T11:45:00Z", now), "15 minutes ago");
  assert.equal(relativeTime("2026-12-16T09:00:00Z", now), "3 hours ago");
  assert.equal(relativeTime("2026-12-13T12:00:00Z", now), "3 days ago");
  assert.equal(relativeTime("nonsense", now), "at an unknown time");

  const d = (e) => describeSweepEntry(e, now);
  assert.equal(d({ state: "current", copy: "2.0" }).level, "ok");
  assert.match(d({ state: "updated", from: "1.0", copy: "2.0", checkedAt: "2026-12-16T11:45:00Z" }).text, /from Claude 1\.0 to 2\.0 15 minutes ago/);
  const open = d({ state: "pending", reason: "open", copy: "1.0", source: "2.0", since: "2026-12-16T11:00:00Z" });
  assert.equal(open.level, "info", "an open profile waiting is normal, not a warning");
  assert.match(open.text, /until you quit it/);
  assert.match(d({ state: "pending", reason: "recovered" }).text, /cut off/);
  const failed = d({ state: "failed", copy: "1.0", source: "2.0", message: "boom", failedAt: "2026-12-16T11:45:00Z" });
  assert.equal(failed.level, "warn");
  assert.match(failed.text, /boom/);
  assert.equal(d(undefined).text, "not checked yet");
});

test("parseElapsed: reads ps's elapsed time", async () => {
  const { parseElapsed } = await import("../src/appclone.js");
  assert.equal(parseElapsed("00:05"), 5);
  assert.equal(parseElapsed("   12:34\n"), 754);
  assert.equal(parseElapsed("01:02:03"), 3723);
  assert.equal(parseElapsed("2-01:00:00"), 2 * 86400 + 3600);
  assert.equal(parseElapsed(""), null);
  assert.equal(parseElapsed("junk"), null);
  assert.equal(parseElapsed("1:2:3:4"), null);
});

test("cloneLockIsStale: only an owner that is gone makes a lock stale, never age alone", async () => {
  const { cloneLockIsStale } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-lock-"));
  const lock = path.join(root, "Claude w.app.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), "4242");
  const made = fs.statSync(path.join(lock, "pid")).mtimeMs;
  const day = 24 * 60 * 60 * 1000;

  assert.equal(cloneLockIsStale(lock, { holder: () => null }), true, "no such process");
  assert.equal(cloneLockIsStale(lock, { holder: () => ({ startMs: made - 60_000 }) }), false, "its owner is running");
  assert.equal(cloneLockIsStale(lock, { holder: () => ({ startMs: made - 60_000 }), now: made + day }), false,
    "however long it takes");
  assert.equal(cloneLockIsStale(lock, { holder: () => ({ startMs: made + 60_000 }) }), true,
    "the pid now belongs to a process started after the lock was made");
  assert.equal(cloneLockIsStale(lock, { holder: () => ({ startMs: null }) }), false, "running, start unknown: kept");

  fs.rmSync(path.join(lock, "pid"));
  assert.equal(cloneLockIsStale(lock), false, "no pid, just made");
  assert.equal(cloneLockIsStale(lock, { now: Date.now() + 60_000 }), true, "no pid, and old");
  assert.equal(cloneLockIsStale(path.join(root, "none.lock")), false, "no lock is not a stale lock");
  fs.rmSync(root, { recursive: true, force: true });
});

test("tryCloneLock: one holder at a time, taken over only from an owner that is gone", async (t) => {
  if (process.platform === "win32") {
    t.skip("uses ps");
    return;
  }
  const { spawn, spawnSync } = await import("node:child_process");
  const { tryCloneLock, cloneLockIsStale, cloneLockPath, clearStaleLock } = await import("../src/appclone.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = path.join(root, "apps", "Claude w.app");
  const lock = cloneLockPath(clone);
  const pidOf = () => fs.readFileSync(path.join(lock, "pid"), "utf8");
  const others = () => fs.readdirSync(path.dirname(lock)).filter((n) => n !== path.basename(lock));
  const holdAs = (pid, { ageMs = 0 } = {}) => {
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "pid"), String(pid));
    if (ageMs) {
      const then = new Date(Date.now() - ageMs);
      fs.utimesSync(path.join(lock, "pid"), then, then);
      fs.utimesSync(lock, then, then);
    }
  };

  const release = tryCloneLock(clone);
  assert.ok(release, "free, so taken (and the copies folder made if missing)");
  assert.equal(pidOf(), String(process.pid), "with its pid in it from the start");
  assert.deepEqual(others(), [], "nothing left beside it from making it");
  assert.equal(tryCloneLock(clone), null, "held by a live process, so refused");
  release();
  assert.equal(fs.existsSync(lock), false);

  // A live owner keeps its lock at any age: this process, as seen a day on.
  holdAs(process.pid);
  assert.equal(cloneLockIsStale(lock, { now: Date.now() + 24 * 60 * 60 * 1000 }), false);
  assert.equal(tryCloneLock(clone), null);

  // An owner that died: taken over.
  holdAs(spawnSync("/usr/bin/true").pid);
  const r2 = tryCloneLock(clone);
  assert.ok(r2, "a dead owner's lock is taken over");
  assert.equal(pidOf(), String(process.pid));
  assert.deepEqual(others(), [], "the old lock is gone, not set aside");
  r2();

  // Its pid since reused by a process that started after the lock was made.
  const reuser = spawn("/bin/sleep", ["30"]);
  t.after(() => reuser.kill());
  holdAs(reuser.pid, { ageMs: 60 * 60 * 1000 });
  const r3 = tryCloneLock(clone);
  assert.ok(r3, "a reused pid does not keep a lock alive");
  r3();

  // Two processes that both judged a lock stale: the second one to act finds
  // the first one's fresh lock in its place. It must put it back, not delete it.
  holdAs(process.pid);
  assert.equal(clearStaleLock(lock), false, "a live lock is not cleared");
  assert.equal(pidOf(), String(process.pid), "it is back where it was, with its owner");
  assert.deepEqual(others(), [], "and nothing left beside it");
  holdAs(spawnSync("/usr/bin/true").pid);
  assert.equal(clearStaleLock(lock), true);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(clearStaleLock(lock), true, "already gone counts as cleared");
});

test("ensureColoredClone: refuses to rebuild a copy another process is updating", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-lockclone-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const source = path.join(root, "Source.app");
  fs.mkdirSync(path.join(source, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(source, "Contents", "Info.plist"), "<plist/>");
  // This test process holds the lock, as a launcher or a sweep would.
  const lock = path.join(home, "Library", "Application Support", "claude-multiprofile", "apps", "Claude w.app.lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { ensureColoredClone } from ${JSON.stringify(path.resolve("src/appclone.js"))};
    try { ensureColoredClone({ name: "w", claudeAppPath: ${JSON.stringify(source)}, color: null }); console.log("built"); }
    catch (e) { console.log(e.message); }
  `], { encoding: "utf8", env: { ...process.env, HOME: home } }).trim();
  assert.match(out, /being updated right now/);
  assert.equal(fs.existsSync(path.join(path.dirname(lock), "Claude w.app")), false, "nothing was built");
  assert.equal(fs.existsSync(lock), true, "and someone else's lock was left alone");
});

// A sandbox for the sweep: stand-in Claude apps, a registry, a status file and
// a log, all under one temp folder.
async function sweepSandbox(t) {
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-sweep-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "launch.js");
  fs.writeFileSync(helper, HELPER_JS);
  const apps = path.join(root, "apps");
  fs.mkdirSync(apps);
  const registry = path.join(root, "profiles.json");
  const statusFile = path.join(root, "status.json");
  const logFile = path.join(root, "launch.log");

  const app = (dir, version, { id = "com.anthropic.claudefordesktop", icon = false, signed = false } = {}) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, "Contents", "Resources"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string>` +
      (signed ? `<key>CFBundleExecutable</key><string>Claude</string>` : "") + `</dict></plist>`);
    fs.writeFileSync(path.join(dir, "Contents", "Resources", "app.asar"), `build ${version}`);
    if (icon) {
      fs.copyFileSync("/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericApplicationIcon.icns",
        path.join(dir, "Contents", "Resources", "icon.icns"));
    }
    if (signed) {
      fs.mkdirSync(path.join(dir, "Contents", "MacOS"), { recursive: true });
      fs.copyFileSync("/usr/bin/true", path.join(dir, "Contents", "MacOS", "Claude"));
      execFileSync("/usr/bin/codesign", ["-s", "-", "--force", dir], { stdio: "pipe" });
    }
    return dir;
  };
  const copyOf = (name) => path.join(apps, `Claude ${name}.app`);
  const versionOf = (dir) => {
    const m = fs.readFileSync(path.join(dir, "Contents", "Info.plist"), "utf8").match(/CFBundleShortVersionString<\/key><string>([^<]*)/);
    return m && m[1];
  };
  const profiles = (list) => fs.writeFileSync(registry, JSON.stringify({ version: 1, profiles: list }));
  const desktop = (name, source, extra = {}) => ({
    name, type: "desktop", code: null,
    desktop: { appPath: path.join(root, "launchers", `Claude ${name.toUpperCase()}.app`), dataDir: path.join(root, `Claude-${name}`), claudeAppPath: source, color: null, ...extra },
  });
  const sweep = (env = {}) => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", helper, "--sweep", registry, apps, statusFile],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: logFile, ...env } }).trim();
  const status = () => JSON.parse(fs.readFileSync(statusFile, "utf8"));
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "");
  const leftovers = (name) => [".refreshing", ".previous", ".lock"].filter((s) => fs.existsSync(copyOf(name) + s));
  return { root, helper, apps, app, copyOf, versionOf, profiles, desktop, sweep, status, log, leftovers };
}

test("sweep: brings every closed copy that is behind up to its source, and touches nothing else", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { hasCustomIcon } = await import("../src/appclone.js");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0", { icon: true });
  s.app(s.copyOf("work"), "1.0.0", { icon: true });
  s.app(s.copyOf("home"), "1.9.0");
  s.app(s.copyOf("current"), "2.0.0");
  s.app(s.copyOf("ahead"), "2.1.0");
  const p = [
    s.desktop("work", source, { color: "teal" }),
    s.desktop("home", source),
    s.desktop("current", source),
    s.desktop("ahead", source),
    s.desktop("legacy", source), // pre-v0.1.23: no copy of its own
    { name: "codeonly", type: "code", code: { configDir: "/c" }, desktop: null },
  ];
  s.profiles(p);
  // Profile data the sweep must never touch.
  const dataDir = p[0].desktop.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "config.json"), '{"oauth":"keep me"}');
  const currentIno = fs.statSync(s.copyOf("current")).ino;

  const out = s.sweep();
  assert.match(out, /work: updated 1\.0\.0 -> 2\.0\.0/);
  assert.match(out, /home: updated 1\.9\.0 -> 2\.0\.0/);
  assert.equal(s.versionOf(s.copyOf("work")), "2.0.0");
  assert.equal(s.versionOf(s.copyOf("home")), "2.0.0");
  assert.equal(fs.readFileSync(path.join(s.copyOf("work"), "Contents", "Resources", "app.asar"), "utf8"), "build 2.0.0", "the whole bundle, not just its version");
  assert.equal(hasCustomIcon(s.copyOf("work")), true, "its colour is put back on the new copy");
  assert.equal(s.versionOf(s.copyOf("ahead")), "2.1.0", "a copy ahead of its source is never downgraded");
  assert.equal(fs.statSync(s.copyOf("current")).ino, currentIno, "a current copy is not rebuilt");
  assert.equal(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"), '{"oauth":"keep me"}', "profile data untouched");
  for (const n of ["work", "home"]) assert.deepEqual(s.leftovers(n), [], `${n}: nothing left beside the copy`);

  const st = s.status();
  assert.equal(st.profiles.work.state, "updated");
  assert.equal(st.profiles.current.state, "current");
  assert.equal(st.profiles.ahead.state, "current");
  assert.equal(st.profiles.legacy.state, "no-copy");
  assert.equal(st.profiles.codeonly, undefined, "Code-only profiles are not Desktop profiles");
  assert.ok(Date.parse(st.lastRun) > 0);
  assert.match(s.log(), /Claude WORK: INFO updating the copy from 1\.0\.0 to 2\.0\.0 in the background/, "logged under the profile's own label, as doctor reads it");
  assert.match(s.log(), /Claude WORK: INFO updated the copy from 1\.0\.0 to 2\.0\.0/);

  // Nothing changed since: the next sweep copies nothing.
  const before = s.log();
  const workIno = fs.statSync(s.copyOf("work")).ino;
  assert.match(s.sweep(), /work: current/);
  assert.equal(s.log(), before, "a no-op sweep does not even log");
  assert.equal(fs.statSync(s.copyOf("work")).ino, workIno, "and does not rebuild");
});

test("sweep: an open copy is left alone and marked pending, then updated once it is quit", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { spawn } = await import("node:child_process");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  s.app(s.copyOf("work"), "1.0.0");
  s.profiles([s.desktop("work", source)]);

  // A process that looks, to ps, like this copy's Claude running.
  const proc = spawn("/bin/sleep", ["60"], { argv0: path.join(s.copyOf("work"), "Contents", "MacOS", "Claude"), stdio: "ignore" });
  t.after(() => proc.kill());
  await new Promise((r) => setTimeout(r, 300));
  const ino = fs.statSync(s.copyOf("work")).ino;

  assert.match(s.sweep(), /work: pending \(open\)/);
  assert.equal(fs.statSync(s.copyOf("work")).ino, ino, "the running copy was not replaced");
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0");
  const first = s.status().profiles.work;
  assert.equal(first.state, "pending");
  assert.equal(first.source, "2.0.0");
  assert.match(s.log(), /open, so its copy stays on 1\.0\.0 until it is quit; 2\.0\.0 is ready/);

  // Still open at the next check: same pending entry, and no second log line.
  const logged = s.log();
  s.sweep();
  assert.equal(s.status().profiles.work.since, first.since, "pending since the first check");
  assert.equal(s.log(), logged);

  proc.kill();
  await new Promise((r) => proc.once("exit", r));
  assert.match(s.sweep(), /work: updated 1\.0\.0 -> 2\.0\.0/);
  assert.equal(s.versionOf(s.copyOf("work")), "2.0.0");
});

test("sweep: a failed update keeps the old copy, is not retried for the same version, and is for a new one", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript and codesign are macOS only");
    return;
  }
  const s = await sweepSandbox(t);
  const sourcePath = path.join(s.root, "Claude.app");
  // Signed, then changed: what a copy taken while Claude replaces itself
  // looks like. Its version reads fine; only the signature tells.
  s.app(sourcePath, "2.0.0", { signed: true });
  fs.writeFileSync(path.join(sourcePath, "Contents", "Resources", "app.asar"), "half-written");
  s.app(s.copyOf("work"), "1.0.0");
  s.profiles([s.desktop("work", sourcePath)]);

  assert.match(s.sweep(), /work: failed/);
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0", "the old copy is still there, whole");
  assert.equal(fs.readFileSync(path.join(s.copyOf("work"), "Contents", "Resources", "app.asar"), "utf8"), "build 1.0.0");
  assert.deepEqual(s.leftovers("work"), [], "no half-made copy and no lock left behind");
  const failed = s.status().profiles.work;
  assert.equal(failed.state, "failed");
  assert.match(failed.message, /code signature/);
  assert.match(s.log(), /ERROR could not update the copy from 1\.0\.0 to 2\.0\.0: .*code signature.*; kept 1\.0\.0/);

  // Same source version: not copied again until the hour is up.
  const attempts = () => (s.log().match(/updating the copy from/g) || []).length;
  s.sweep();
  assert.equal(attempts(), 1, "no second copy of the same broken build");
  assert.equal(s.status().profiles.work.failedAt, failed.failedAt, "the original failure time is kept");

  // A new Claude version is worth trying straight away.
  s.app(sourcePath, "2.0.1", { signed: true });
  assert.match(s.sweep(), /work: updated 1\.0\.0 -> 2\.0\.1/);
  assert.equal(attempts(), 2);
});

test("sweep: an update cut off part-way is undone first, and finished at the next check", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  // The worst cut: between the two moves of a swap. No copy at its path, the
  // previous one beside it, and a half-made new one too.
  s.app(s.copyOf("work") + ".previous", "1.0.0");
  fs.mkdirSync(s.copyOf("work") + ".refreshing");
  s.profiles([s.desktop("work", source)]);

  assert.match(s.sweep(), /work: pending \(recovered\)/);
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0", "the previous copy is back at its path");
  assert.deepEqual(s.leftovers("work"), []);
  assert.match(s.log(), /put the previous copy back/);

  assert.match(s.sweep(), /work: updated 1\.0\.0 -> 2\.0\.0/);
});

test("sweep and launcher: one update of a copy at a time", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { spawnSync, execFileSync } = await import("node:child_process");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  s.app(s.copyOf("work"), "1.0.0");
  s.profiles([s.desktop("work", source)]);
  const lock = s.copyOf("work") + ".lock";

  // Held by a live process (this one): the sweep skips the copy.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
  assert.match(s.sweep(), /work: busy/);
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0");

  // A launcher click waits for it, briefly here, then opens the copy as it is.
  execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, s.copyOf("work"), source, "", path.join(s.root, "data"), "Claude WORK", "-a", s.copyOf("work")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LOCK_WAIT: "0.5" } });
  assert.match(s.log(), /another update of this copy is still running; opening it as it is/);
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0", "the launcher did not update it either");
  assert.equal(fs.readFileSync(path.join(lock, "pid"), "utf8"), String(process.pid), "and left the other holder's lock alone");

  // Held by a process that has since died: taken over.
  const dead = spawnSync("/usr/bin/true").pid;
  fs.writeFileSync(path.join(lock, "pid"), String(dead));
  assert.match(s.sweep(), /work: updated 1\.0\.0 -> 2\.0\.0/);
  assert.match(s.log(), /left its lock behind; took it over/);
  assert.deepEqual(s.leftovers("work"), [], "and released afterwards");
});

test("sweep: acts only on what this tool made", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  const impostor = s.app(path.join(s.root, "Other.app"), "9.0.0", { id: "com.example.other" });
  s.app(s.copyOf("work"), "1.0.0");
  s.app(s.copyOf("odd"), "1.0.0", { id: "com.example.notclaude" });
  s.profiles([
    s.desktop("work", impostor), // a source that is not Claude
    s.desktop("odd", source), // a "copy" that is not Claude
    { ...s.desktop("x", source), name: "../../escape" }, // a name that is a path
    { ...s.desktop("y", source), name: "__proto__" },
  ]);
  s.sweep();
  const st = s.status();
  assert.equal(st.profiles.work.state, "skipped");
  assert.match(st.profiles.work.message, /is not Claude/);
  assert.equal(st.profiles.odd.state, "skipped");
  assert.equal(s.versionOf(s.copyOf("work")), "1.0.0");
  assert.equal(s.versionOf(s.copyOf("odd")), "1.0.0");
  assert.deepEqual(st.skipped, ["../../escape", "__proto__"]);
  assert.equal(Object.keys(st.profiles).length, 2);

  // A missing profile list is reported in the status, not thrown.
  fs.rmSync(path.join(s.root, "profiles.json"));
  assert.match(s.sweep(), /^error: no profile list/);
  assert.match(s.status().error, /no profile list/);
});

test("launch helper: a launcher's first argument is never mistaken for --sweep", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const s = await sweepSandbox(t);
  const run = (...args) => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, ...args],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LAUNCH_DRY_RUN: "1" } }).trim();
  assert.equal(run("--sweep"), "error: missing arguments");
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  const clone = s.app(s.copyOf("w"), "1.0.0");
  assert.equal(run(clone, source, "", path.join(s.root, "d"), "Claude W", "-a", clone), "not running: would-refresh 1.0.0 -> 2.0.0", "the launcher form still decides as before");
});

test("cli: updater is a command, listed in the help", () => {
  const src = fs.readFileSync(path.resolve("src/cli.js"), "utf8");
  const handlers = src.slice(src.indexOf("const handlers = {"), src.indexOf("};", src.indexOf("const handlers = {")));
  assert.match(handlers, /\bupdater\b/);
  assert.match(src, /updater \[on\|off\|run\]/, "listed in the help");
  assert.match(src, /value: "updater"/, "and in the interactive menu");
});

test("doctor --undo covers the background updater's LaunchAgent", async () => {
  const { fixTargets } = await import("../src/snapshot.js");
  const { AGENT_PLIST } = await import("../src/updater.js");
  assert.ok(fixTargets({ profiles: [] }).files.includes(AGENT_PLIST));
});

test("removeClone: takes what a cut-off update left too, and waits out an update in progress", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-rmclone-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const apps = path.join(home, "Library", "Application Support", "claude-multiprofile", "apps");
  const clone = path.join(apps, "Claude w.app");
  const remove = (opts) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { removeClone } from ${JSON.stringify(path.resolve("src/appclone.js"))};
    try { console.log(String(removeClone("w", ${JSON.stringify(opts)}))); } catch (e) { console.log(e.message); }
  `], { encoding: "utf8", env: { ...process.env, HOME: home } }).trim();

  for (const x of [clone, clone + ".previous", clone + ".refreshing"]) fs.mkdirSync(x, { recursive: true });
  assert.equal(remove({}), "true");
  assert.deepEqual(fs.readdirSync(apps), [], "copy, leftovers and its own lock all gone");
  assert.equal(remove({}), "false", "nothing left to remove");

  fs.mkdirSync(clone);
  fs.mkdirSync(clone + ".lock");
  fs.writeFileSync(path.join(clone + ".lock", "pid"), String(process.pid)); // a live holder
  assert.match(remove({ timeoutMs: 300 }), /being updated/);
  assert.equal(fs.existsSync(clone), true, "left in place while another process works on it");
});

test("updater: turning it off or reloading it waits for an update in progress", async () => {
  const { waitForUpdatesToFinish } = await import("../src/updater.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-idle-"));
  assert.equal(waitForUpdatesToFinish({ clonesDir: path.join(root, "none"), timeoutMs: 0 }), true, "no copies folder");
  assert.equal(waitForUpdatesToFinish({ clonesDir: root, timeoutMs: 0 }), true, "no locks");
  const lock = path.join(root, "Claude w.app.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid)); // live
  const t0 = Date.now();
  assert.equal(waitForUpdatesToFinish({ clonesDir: root, timeoutMs: 300 }), false, "a live update is waited for, up to the limit");
  assert.ok(Date.now() - t0 >= 250);
  fs.rmSync(lock, { recursive: true });
  assert.equal(waitForUpdatesToFinish({ clonesDir: root, timeoutMs: 0 }), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("launcher that gives up waiting marks the lock, and the sweep backs off its swap", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { HELPER_JS } = await import("../src/launchhelper.js");
  // The sweep's pre-swap check, as written in the helper.
  assert.match(HELPER_JS, /running\(clone\)\.length > 0 \|\| exists\(clone \+ '\.lock\/opened'\)/);
  const { execFileSync } = await import("node:child_process");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  s.app(s.copyOf("work"), "1.0.0");
  const lock = s.copyOf("work") + ".lock";
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
  execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, s.copyOf("work"), source, "", path.join(s.root, "data"), "Claude WORK", "-a", s.copyOf("work")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LOCK_WAIT: "0.3" } });
  assert.equal(fs.existsSync(path.join(lock, "opened")), true, "the holder is told the copy is being opened");
});

// ---------------------------------------------------------------------------
// #34 review: the races between the sweep, the launchers and other commands
// ---------------------------------------------------------------------------

test("updater on: waits for launchd to finish unloading, and retries a refused load", async () => {
  const { installAgent } = await import("../src/updater.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-agent-"));
  const plistPath = path.join(root, "LaunchAgents", "agent.plist");
  // bootout returns while launchd is still removing the job: print keeps
  // finding it twice, and the first bootstrap is refused as it is in a real
  // mid-sweep reload.
  const calls = [];
  let lingering = 2;
  let refusals = 1;
  const launchctl = (args) => {
    calls.push(args[0]);
    if (args[0] === "print") return { status: lingering-- > 0 ? 0 : 113, stdout: "", stderr: "" };
    if (args[0] === "bootstrap" && refusals-- > 0) return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const naps = [];
  installAgent({ plistPath, launchctl, writeHelper: () => {}, content: "v1", clonesDir: path.join(root, "apps"), sleep: (ms) => naps.push(ms) });
  assert.deepEqual(calls, ["bootout", "print", "print", "print", "bootstrap", "bootstrap"]);
  assert.equal(naps.length, 3, "a pause between each look and before the retry");
  fs.rmSync(root, { recursive: true, force: true });
});

test("repaintClone: waits for an update of the copy, and says so if it lasts", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-repaint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = path.join(root, "Claude w.app");
  fs.mkdirSync(path.join(clone, "Contents"), { recursive: true });
  fs.mkdirSync(clone + ".lock");
  fs.writeFileSync(path.join(clone + ".lock", "pid"), String(process.pid));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { repaintClone } from ${JSON.stringify(path.resolve("src/appclone.js"))};
    try { repaintClone(${JSON.stringify(clone)}, "teal", { timeoutMs: 300 }); console.log("painted"); }
    catch (e) { console.log(String(e.code) + " " + e.message); }
  `], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "" } }).trim();
  assert.match(out, /^CLONE_BUSY .*being updated right now/);
  assert.equal(fs.existsSync(clone + ".refreshing"), false, "nothing was built beside it");
});

test("launch helper: the same lock rules as Node, and a takeover never deletes a live lock", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { spawn, spawnSync, execFileSync } = await import("node:child_process");
  const { parseElapsed } = await import("../src/appclone.js");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  s.profiles([s.desktop("work", source)]);
  const lock = s.copyOf("work") + ".lock";
  const holdAs = (pid, ageSeconds = 0) => {
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "pid"), String(pid));
    if (ageSeconds) {
      const then = new Date(Date.now() - ageSeconds * 1000);
      fs.utimesSync(path.join(lock, "pid"), then, then);
    }
  };
  const besideLock = () => fs.readdirSync(s.apps).filter((n) => n.startsWith("Claude work.app.lock."));

  // A live owner keeps its lock at any age (the old rule took over after ten
  // minutes). launchd, pid 1, has been running since boot: make the lock
  // older than the old limit but younger than launchd.
  const up = parseElapsed(execFileSync("/bin/ps", ["-o", "etime=", "-p", "1"], { encoding: "utf8" }));
  if (up > 11 * 60) {
    s.app(s.copyOf("work"), "1.0.0");
    holdAs(1, Math.min(up - 30, 60 * 60));
    assert.match(s.sweep(), /work: busy/);
    assert.equal(s.versionOf(s.copyOf("work")), "1.0.0");
    assert.equal(fs.readFileSync(path.join(lock, "pid"), "utf8"), "1", "left with its owner");
  }

  // A reused pid: the process that has it now started after the lock.
  const reuser = spawn("/bin/sleep", ["30"]);
  t.after(() => reuser.kill());
  s.app(s.copyOf("work"), "1.0.0");
  holdAs(reuser.pid, 60 * 60);
  assert.match(s.sweep(), /work: updated 1\.0\.0 -> 2\.0\.0/);
  assert.deepEqual(s.leftovers("work"), []);
  assert.deepEqual(besideLock(), [], "neither the set-aside lock nor a half-made one is left");

  // A dead owner, for the launcher: taken over, and the copy updated.
  s.app(s.copyOf("work"), "1.0.0");
  holdAs(spawnSync("/usr/bin/true").pid);
  execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, s.copyOf("work"), source, "", path.join(s.root, "data"), "Claude WORK", "-a", s.copyOf("work")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LAUNCH_ASSUME: "leave" } });
  assert.equal(s.versionOf(s.copyOf("work")), "2.0.0");
  assert.deepEqual(s.leftovers("work"), []);
  assert.deepEqual(besideLock(), []);
});

test("launch helper: a launcher that cannot get the lock never opens a copy that is not there", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0");
  // An update holds the lock and is between its two moves: the copy is at
  // .previous, nothing is at its own path.
  s.app(s.copyOf("work") + ".previous", "1.0.0");
  const lock = s.copyOf("work") + ".lock";
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
  const launch = () => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, s.copyOf("work"), source, "", path.join(s.root, "data"), "Claude WORK", "-a", s.copyOf("work")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LOCK_WAIT: "0.3", CMP_LAUNCH_ASSUME: "leave" } }).trim();

  assert.equal(launch(), "not opened");
  assert.match(s.log(), /not opening it/);
  assert.equal(fs.existsSync(s.copyOf("work")), false, "the holder's folders are the holder's to move");
  assert.equal(s.versionOf(s.copyOf("work") + ".previous"), "1.0.0");

  // Once the holder is gone, the next click recovers the copy and opens it.
  fs.rmSync(lock, { recursive: true });
  assert.equal(launch(), "opened");
  assert.equal(fs.existsSync(s.copyOf("work")), true);
  assert.match(s.log(), /put the previous copy back/);
});

test("launch helper: an update builds with the colour the registry has once it holds the lock", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("osascript is macOS only");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const { hasCustomIcon, shownColor, COLORS } = await import("../src/appclone.js");
  const { HELPER_JS } = await import("../src/launchhelper.js");
  const s = await sweepSandbox(t);
  const source = s.app(path.join(s.root, "Claude.app"), "2.0.0", { icon: true });
  const registry = path.join(s.root, "profiles.json");
  const launch = (hue) => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", s.helper, s.copyOf("work"), source, hue, path.join(s.root, "data"), "Claude WORK", "-a", s.copyOf("work")],
    { encoding: "utf8", env: { ...process.env, CMP_LAUNCH_LOG: path.join(s.root, "launch.log"), CMP_LAUNCH_ASSUME: "leave", CMP_REGISTRY: registry, CMP_CLONES: s.apps } }).trim();

  // Built with no colour; `color work teal` ran since.
  s.app(s.copyOf("work"), "1.0.0", { icon: true });
  s.profiles([s.desktop("work", source, { color: "teal" })]);
  launch("");
  assert.equal(s.versionOf(s.copyOf("work")), "2.0.0");
  assert.equal(shownColor(s.copyOf("work")), "teal", "the registry's colour, not the launcher's");

  // Built with pink; `color work none` ran since.
  s.app(path.join(s.root, "Claude.app"), "3.0.0", { icon: true });
  s.profiles([s.desktop("work", source, { color: null })]);
  launch(String(COLORS.pink));
  assert.equal(s.versionOf(s.copyOf("work")), "3.0.0");
  assert.equal(hasCustomIcon(s.copyOf("work")), false);

  // The sweep reads it the same way, after taking the lock, not at its start.
  const sweepOne = HELPER_JS.slice(HELPER_JS.indexOf("function sweepOne("), HELPER_JS.indexOf("function sweep("));
  const locked = sweepOne.indexOf("takeLock(clone, 0)");
  assert.ok(locked > 0 && sweepOne.indexOf("hue = hueNow(registryPath, clonesDir, clone, hue)") > locked);
});

test("doctor: a copy being updated right now is not reported or cleaned up as a cut-off update", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("Desktop profiles are macOS only");
    return;
  }
  const { execFileSync, spawnSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmp-doclock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cfg = path.join(root, "config");
  const appSupport = path.join(home, "Library", "Application Support");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, NO_COLOR: "1" };
  const claude = (dir, version) => {
    fs.mkdirSync(path.join(dir, "Contents", "Resources"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  };
  const source = path.join(root, "Source.app");
  claude(source, "2.0.0");
  const clone = path.join(appSupport, "claude-multiprofile", "apps", "Claude work.app");
  claude(clone, "2.0.0");
  const dataDir = path.join(appSupport, "Claude-WORK");
  fs.mkdirSync(dataDir, { recursive: true });
  const appPath = path.join(home, "Applications", "Claude WORK.app");
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { compileApp } from ${JSON.stringify(path.resolve("src/desktop.js"))};
    compileApp(${JSON.stringify({ name: "work", dataDir, appPath, claudeAppPath: clone, dedicatedBundle: true, sourceAppPath: source, color: null })});
  `], { env });
  fs.mkdirSync(path.join(cfg, "claude-multiprofile"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "claude-multiprofile", "profiles.json"), JSON.stringify({
    version: 1, profiles: [{ name: "work", type: "desktop", code: null, desktop: { dataDir, appPath, claudeAppPath: source, color: null } }],
  }));
  const doctor = (...args) => spawnSync(process.execPath, [path.resolve("bin/claude-multiprofile.js"), "doctor", ...args], { encoding: "utf8", env, timeout: 120_000 }).stdout;

  // An update in progress: its half-made copy beside the real one, its lock
  // held by a live process (this one).
  claude(clone + ".refreshing", "3.0.0");
  const lock = clone + ".lock";
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
  let out = doctor();
  assert.match(out, /work: its copy is being updated right now/);
  assert.doesNotMatch(out, /cut off part-way/);
  doctor("--fix");
  assert.equal(fs.existsSync(clone + ".refreshing"), true, "--fix leaves an update in progress alone");
  assert.equal(fs.readFileSync(path.join(lock, "pid"), "utf8"), String(process.pid));

  // The same folders with no one updating: a cut-off update, cleaned up.
  fs.rmSync(lock, { recursive: true });
  out = doctor();
  assert.match(out, /work: an update of its copy was cut off part-way/);
  doctor("--fix");
  assert.equal(fs.existsSync(clone + ".refreshing"), false);
  assert.equal(fs.existsSync(lock), false, "and the lock it took is released");
});
