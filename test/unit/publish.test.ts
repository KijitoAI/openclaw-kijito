// The ClawHub publish recipe passes the listing's topics (ClawHub showed none for 0.1.7).

import * as fs from "node:fs";
import { describe, expect, it } from "vitest";

const script = fs.readFileSync(new URL("../../scripts/clawhub-publish.sh", import.meta.url), "utf8");
const readme = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");

describe("ClawHub publish recipe", () => {
  it("publishes this folder as a package with topics, the source repo and the source commit", () => {
    expect(script).toMatch(/"clawhub@\$CLAWHUB_VERSION" package publish \./);
    expect(script).toMatch(/--topics "\$TOPICS"/);
    expect(script).toMatch(/--source-repo KijitoAI\/openclaw-kijito/);
    expect(script).toMatch(/--source-commit "\$\(git rev-parse HEAD\)"/);
  });

  it("names at least three plain topics, none of them blank", () => {
    const m = /^TOPICS="([^"]+)"$/m.exec(script);
    expect(m).not.toBeNull();
    const topics = m![1]!.split(",").map((t) => t.trim());
    expect(topics.length).toBeGreaterThanOrEqual(3);
    expect(topics.every((t) => /^[A-Za-z][A-Za-z ]{1,40}$/.test(t))).toBe(true);
  });

  it("pins the ClawHub CLI instead of running whatever is latest at release time (NIT-8)", () => {
    expect(script).toMatch(/^CLAWHUB_VERSION="0\.28\.0"$/m);
    expect(script).toMatch(/npx -y "clawhub@\$CLAWHUB_VERSION" package publish/);
    expect(script).not.toMatch(/npx -y clawhub /);
  });

  it("refuses a dirty tree and builds dist/ from the commit it attests, before publishing (NIT-8)", () => {
    const clean = script.indexOf('if [ -n "$(git status --porcelain)" ]');
    const ci = script.indexOf("npm ci");
    const build = script.indexOf("npm run build");
    const recheck = script.indexOf('if [ -n "$(git status --porcelain)" ]', build);
    const publish = script.indexOf("package publish");
    expect(clean).toBeGreaterThan(-1);
    expect(clean).toBeLessThan(ci);
    expect(ci).toBeLessThan(build);
    expect(build).toBeLessThan(recheck);
    expect(recheck).toBeLessThan(publish);
    expect(script).toMatch(/set -eu/);
  });

  it("is executable and named in the README", () => {
    expect(fs.statSync(new URL("../../scripts/clawhub-publish.sh", import.meta.url)).mode & 0o111).not.toBe(0);
    expect(readme).toContain("scripts/clawhub-publish.sh");
  });
});
