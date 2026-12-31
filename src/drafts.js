import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { begin, end, redact } from "./analysis.js";

const hash = value => createHash("sha256").update(value).digest("hex");

export function managed(text) {
  const parts = text.split(begin);
  const ends = text.split(end);
  if (parts.length === 1 && ends.length === 1) {
    return { before: text ? text + "\n\n" : "", after: "", supplemental: !!text.trim() };
  }
  if (parts.length !== 2 || ends.length !== 2 || !parts[1].includes(end)) {
    throw new Error("Invalid RepoDoc markers. Review README manually.");
  }
  const before = parts[0], after = ends[1];
  return { before, after, supplemental: !!(before + after).trim() };
}

export function validate(markdown) {
  // Recognize documentation examples without relaxing the redaction applied
  // to repository data before it leaves the machine.
  const check = markdown
    .replace(/\*\*jsonwebtoken:\*\*/gi, "JWT library")
    .replace(/\bbearer tokens?(?=[\s.,;]|$)/gi, "authentication token")
    .replace(/\b(?:password|\w*api_key)\s*=\s*["']?(?:your_wifi_password|your_key_here|[a-z0-9]{1,6}\.\.\.)["']?(?=[;\s)]|$)/gi, "example");
  if (redact(check) !== check || markdown.includes("[REDACTED]")) {
    throw new Error("Possible credential or redaction placeholder in draft");
  }
  const prose = markdown.replace(/\x60<Script(?:\s+[\w-]+="[^"<>\r\n]*")*\s*\/?>\x60/g, "inline code");
  if (/<(?:script|iframe|object|embed)\b|javascript\s*:/i.test(prose) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(markdown)) {
    throw new Error("Unsafe markup or control characters in draft");
  }
  let fence;
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (!match) continue;
    if (!fence) fence = match[1];
    else if (match[1].startsWith(fence) && !match[2].trim()) fence = null;
  }
  if (fence) throw new Error("Unclosed Markdown code fence");
}

export function assemble(original, generated) {
  const { before, after, supplemental } = managed(original);
  const body = generated.trim();
  const heading = supplemental ? /^##\s+\S/ : /^#\s+\S/;
  if (!heading.test(body) || body.includes(begin) || body.includes(end) ||
      !body.includes("\n") || !body.split("\n").slice(1).join("").trim()) {
    throw new Error("Generated Markdown has invalid headings, markers or no body");
  }
  const result = before + begin + "\n" + body + "\n" + end + (after || "\n");
  validate(result);
  return result;
}

export function diff(previous, files) {
  const current = Object.fromEntries(files.map(f => [f.path, f.sha]));
  const paths = new Set([...Object.keys(previous ?? {}), ...Object.keys(current)]);
  const changed = previous ? [...paths].filter(path => previous[path] !== current[path]) : [];
  return { current, changed };
}

export function draftStore(root, name) {
  // Use a stable repository identity. A preview binds the exact text to the base commit.
  const folder = join(root, "drafts");
  const state = join(root, ".repodoc");
  const id = hash(name).slice(0, 16);
  const index = join(state, id + ".json");
  const meta = existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : null;
  const pathFor = sha => join(folder, name.replace("/", "--") + "--" + id + "--" + sha + ".md");
  const file = meta && pathFor(meta.sha);
  const cached = file && existsSync(file);
  function review() {
    if (!cached || meta.name !== name) throw new Error("No cached draft for " + name);
    const markdown = readFileSync(file, "utf8");
    validate(markdown);
    const revision = hash(JSON.stringify([name, meta.base, meta.sha, meta.path, markdown]));
    return { markdown, revision };
  }
  function save(repo, path, files, markdown) {
    mkdirSync(folder, { recursive: true });
    mkdirSync(state, { recursive: true });
    const sha = repo.default_branch;
    const target = pathFor(sha);
    const next = { name, base: repo.base, sha, path, files, digest: hash(markdown) };
    const temp = index + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify(next));
    writeFileSync(target, markdown, { flag: "wx" });
    renameSync(temp, index);
    return target;
  }
  return { meta, file, cached, review, save,
    matches: text => meta?.digest === hash(text) };
}
