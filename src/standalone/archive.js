// Adapted from claude-desktop-profiles (lib/asar.js and bin/claude-profiles).
// Copyright (c) 2026 Serhii Chernenko. MIT, see LICENSE in this directory.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const bootName = "cmp-boot.js";
const blockSize = 4194304;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function startup(profile, main) {
  return `"use strict";
const { app } = require("electron");
const path = require("node:path");
const { dataDir, configDir, ghConfigDir } = ${JSON.stringify(profile)};
app.setPath("userData", dataDir);
app.setPath("sessionData", dataDir);
app.setPath("logs", path.join(dataDir, "Logs"));
app.setPath("crashDumps", path.join(dataDir, "Crashpad"));
app.commandLine.appendSwitch("user-data-dir", dataDir);
process.env.CLAUDE_CONFIG_DIR = configDir;
if (ghConfigDir) process.env.GH_CONFIG_DIR = ghConfigDir;
// Leave OAuth and deep links with the original installation.
for (const method of ["setAsDefaultProtocolClient", "removeAsDefaultProtocolClient", "isDefaultProtocolClient"]) {
  const original = app[method];
  app[method] = function (scheme, ...args) {
    if (/^claude(?:-|$)/i.test(scheme)) return method !== "isDefaultProtocolClient";
    return original.call(this, scheme, ...args);
  };
}
require("node:module")._load(path.join(__dirname, ${JSON.stringify(main)}), null, true);
`;
}

function unpack(bytes, expected) {
  const length = bytes.readUInt32LE(12);
  const padded = Math.ceil(length / 4) * 4;
  const json = bytes.subarray(16, 16 + length);
  if (bytes.readUInt32LE() !== 4 || bytes.readUInt32LE(4) !== padded + 8 ||
      bytes.readUInt32LE(8) !== padded + 4 || bytes.length < 16 + padded ||
      hash(json) !== expected) throw new Error("Unsupported or damaged ASAR header");
  const header = JSON.parse(json);
  const data = bytes.subarray(16 + padded);
  function read(name) {
    let entry = header;
    for (const part of name.replace(/^\.\//, "").split("/")) {
      entry = entry?.files?.[part];
    }
    const offset = Number(entry?.offset);
    const integrity = entry?.integrity;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || entry.unpacked || entry.link || integrity?.algorithm !== "SHA256" ||
        integrity.blockSize !== blockSize) throw new Error("Unsupported ASAR entry " + name);
    const file = data.subarray(offset, offset + entry.size);
    if (file.length !== entry.size || hash(file) !== integrity.hash) throw new Error("Invalid " + name);
    return file;
  }
  return { header, data, read };
}

// Preserve existing packed offsets, unpacked resources and the original main.
export function packageProfile(bytes, expected, profile) {
  const { header, data, read } = unpack(bytes, expected);
  const pkg = JSON.parse(read("package.json"));
  const main = pkg.main;
  if (!main || typeof main !== "string" || path.isAbsolute(main) || main.split("/").includes("..") ||
      pkg.type === "module" || main.endsWith(".mjs") || header.files[bootName] || pkg.cdpOriginalMain) {
    throw new Error("Expected an unmodified CommonJS Claude app");
  }
  read(main);
  const parts = [data];
  let offset = data.length;
  function append(name, text) {
    const file = Buffer.from(text);
    if (file.length > blockSize) throw new Error("Oversized " + name);
    const digest = hash(file);
    header.files[name] = {
      offset: String(offset), size: file.length,
      integrity: { algorithm: "SHA256", blockSize, hash: digest, blocks: [digest] },
    };
    parts.push(file);
    offset += file.length;
  }
  append(bootName, startup(profile, main));
  append("package.json", JSON.stringify({ ...pkg, main: bootName }));
  const json = Buffer.from(JSON.stringify(header));
  const size = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16 + size);
  [4, size + 8, size + 4, json.length].forEach((n, i) => prefix.writeUInt32LE(n, i * 4));
  json.copy(prefix, 16);
  const result = Buffer.concat([prefix, ...parts]);
  const digest = hash(json);
  const check = unpack(result, digest);
  check.read(main);
  check.read(bootName);
  if (JSON.parse(check.read("package.json")).main !== bootName) throw new Error("Invalid entry point");
  return { result, digest };
}

function manifestDigest(entries) {
  return Buffer.from(hash(Object.keys(entries).sort().map(key =>
    key + entries[key].algorithm + entries[key].hash).join("")), "hex");
}

// Electron 41+ also stores a digest of the complete manifest per architecture.
// Keep all integrity checks enabled and reject unfamiliar or inconsistent data.
export function updateManifest(framework, entries, digest) {
  const marker = Buffer.from("AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A");
  const before = manifestDigest(entries);
  const after = manifestDigest({ ...entries, "Resources/app.asar": { algorithm: "SHA256", hash: digest } });
  let index = 0;
  while ((index = framework.indexOf(marker, index)) !== -1) {
    index += marker.length;
    if (framework[index] === 0) continue;
    if (framework[index] !== 1 || framework[index + 1] !== 1 ||
        !framework.subarray(index + 2, index + 34).equals(before)) {
      throw new Error("Unsupported Electron integrity manifest");
    }
    after.copy(framework, index + 2);
  }
}

export function prepareArchive(contents, entries, profile) {
  const archive = path.join(contents, "Resources/app.asar");
  const binary = path.join(contents, "Frameworks/Electron Framework.framework/Electron Framework");
  const entry = entries["Resources/app.asar"];
  if (entry?.algorithm !== "SHA256") throw new Error("Unsupported ASAR integrity format");
  const { result, digest } = packageProfile(readFileSync(archive), entry.hash, profile);
  const framework = readFileSync(binary);
  updateManifest(framework, entries, digest);
  writeFileSync(archive, result);
  writeFileSync(binary, framework);
  return digest;
}
