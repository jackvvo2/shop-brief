#!/usr/bin/env node
// Fails if anything that looks like a credential is committed. Run: npm run scan:secrets
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execSync("git ls-files -co --exclude-standard", { encoding: "utf8" }).split("\n").filter(Boolean)
  .filter((f) => !/^(node_modules|dist)\//.test(f) && f !== "package-lock.json" && f !== "scripts/scan-secrets.mjs");
const patterns = [
  [/sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/, "OpenAI/Anthropic-style key"],
  [/AIza[0-9A-Za-z_-]{35}/, "Google API key"],
  [/AKIA[0-9A-Z]{16}/, "AWS access key"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/, "GitHub token"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/postgres(?:ql)?:\/\/[^\s:@]+:[^\s@]+@(?!127\.0\.0\.1|localhost)/, "database URL with password"],
  [/(OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER)_API_KEY\s*[=:]\s*["']?[A-Za-z0-9_-]{12,}/, "provider API key assignment"],
];
let bad = 0;
for (const f of files) {
  let text;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    for (const [re, name] of patterns) if (re.test(line)) { bad++; console.error(f + ":" + (i + 1) + " " + name); }
  });
}
console.log("scanned " + files.length + " files, " + bad + " findings");
process.exit(bad ? 1 : 0);
