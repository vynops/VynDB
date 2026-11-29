import type { NextConfig } from "next";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

// Installed version shown in Settings -> About: a release manifest (package install)
// takes precedence over Git; otherwise the version is reported as unknown.
function buildInfo() {
  const unknown = { commit: "", date: "", tag: "", source: "unknown", dirty: "" };
  try {
    const manifest = JSON.parse(readFileSync(path.join(process.cwd(), "release-version.json"), "utf8"));
    const valid = /^[a-f0-9]{40}$/i.test(manifest?.commit) && typeof manifest.date === "string" && !Number.isNaN(Date.parse(manifest.date));
    if (!valid) return unknown;
    const tag = typeof manifest.tag === "string" && /^[a-z0-9._-]{1,128}$/i.test(manifest.tag) ? manifest.tag : "";
    return { commit: manifest.commit.toLowerCase(), date: manifest.date, tag, source: "manifest", dirty: "" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unknown;
  }
  try {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (realpathSync(git("rev-parse", "--show-toplevel")).toLowerCase() !== realpathSync(process.cwd()).toLowerCase()) return unknown;
    const commit = git("rev-parse", "--verify", "HEAD^{commit}");
    return {
      commit,
      date: git("show", "-s", "--format=%cI", commit),
      tag: "",
      source: "git",
      dirty: git("status", "--porcelain", "--untracked-files=no") ? "true" : "false",
    };
  } catch {
    return unknown;
  }
}

const build = buildInfo();

const nextConfig: NextConfig = {
  env: {
    VYNDB_BUILD_COMMIT: build.commit,
    VYNDB_BUILD_DATE: build.date,
    VYNDB_BUILD_TAG: build.tag,
    VYNDB_BUILD_SOURCE: build.source,
    VYNDB_BUILD_DIRTY: build.dirty,
  },
};

export default nextConfig;
