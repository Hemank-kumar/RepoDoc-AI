import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyze, promptFor } from "./analysis.js";
import { assemble, managed, validate } from "./drafts.js";
import { themeFor } from "./terminal.js";

const hash = value => createHash("sha256").update(value).digest("hex");

// Keep each generated version, including the handwritten parts of the README.
export function saveLocalReadme(root, name, markdown) {
  const dir = join(root, "drafts", "sync");
  mkdirSync(dir, { recursive: true });
  const stem = name.replace("/", "--") + "--" + hash(markdown).slice(0, 12);
  for (let version = 1; ; version++) {
    const file = join(dir, stem + (version === 1 ? "" : "-" + version) + ".md");
    try {
      writeFileSync(file, markdown, { flag: "wx" });
      return file;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (readFileSync(file, "utf8") === markdown) return file;
    }
  }
}

export function searchTerms(data) {
  const names = new Map([
    ["react", "React"], ["next", "Next.js"], ["express", "Express"],
    ["vue", "Vue"], ["@angular/core", "Angular"], ["@nestjs/core", "NestJS"],
    ["fastapi", "FastAPI"], ["spring-boot", "Spring Boot"], ["tailwindcss", "Tailwind CSS"],
    ["typescript", "TypeScript"], ["mongodb", "MongoDB"], ["mongoose", "Mongoose"],
    ["@google/genai", "Gemini"], ["@octokit/rest", "GitHub REST API"],
    ["@prisma/client", "Prisma"], ["redis", "Redis"], ["vite", "Vite"],
  ]);
  const dependencies = data.manifests.flatMap(item => item.dependencies);
  const terms = [...data.frameworks.map(item => names.get(item.toLowerCase()) ?? item),
    data.repository.language, ...dependencies.map(item => names.get(item))];
  return [...new Set(terms.filter(Boolean))].slice(0, 6);
}

export async function syncRepository({ api, repo, root, writer, apply, readmeOnly = false, log }) {
  const ui = themeFor(log);
  const name = repo.owner.login + "/" + repo.name;
  const folder = join(root, ".repodoc", "sync");
  const file = join(folder, hash(name) + ".json");
  function save(value) {
    mkdirSync(folder, { recursive: true });
    const temp = file + "." + process.pid;
    writeFileSync(temp, JSON.stringify(value, null, 2));
    renameSync(temp, file);
  }
  const snap = await api.snapshot(repo);
  log(ui.row("accent", "Branch", snap.base));
  const readme = await api.getReadme(snap);
  const original = readme?.content ?? "";
  const path = readme?.path ?? "README.md";
  if (!/^(?:\.github\/|docs\/)?readme(?:\.md|\.markdown)?$/i.test(path)) {
    throw new Error("Only Markdown or extensionless README files are supported");
  }
  const description = repo.description ?? "";
  const tree = await api.getRepositoryFiles(snap);
  const entry = tree.find(item => item.path === path);
  if (entry?.mode === "120000" || (!!entry !== !!readme) || (entry && entry.sha !== readme.sha)) {
    throw new Error("README path is ambiguous or a symbolic link. Review manually.");
  }

  let plan = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const sameBase = plan && plan.name === name && plan.base === snap.base && plan.path === path &&
    (plan.sha === snap.default_branch || plan.committed === snap.default_branch);
  if (!sameBase || (description !== plan.previous && description !== plan.description)) {
    if (apply && plan && !plan.done) throw new Error("Stale preview. Run sync without --apply again for " + name);
    const data = await analyze(repo, tree, key => api.getFileContent(snap, key), original, "Documentation refresh");
    const terms = searchTerms(data);
    const { supplemental } = managed(original);
    const task = promptFor({ ...data, searchTerms: terms }, supplemental) +
      "\nUse specific project terminology and relevant searchTerms naturally. Explain the practical use case. No keyword lists, hype, unsupported trends or ranking claims.";
    const pair = await writer.generate(task, { includeDescription: true, terms, supplemental });
    const markdown = assemble(original, pair.markdown);
    plan = { name, base: snap.base, sha: snap.default_branch, path, previous: description,
      description: pair.description, body: pair.markdown, digest: hash(markdown), terms };
    save(plan);
  }

  const markdown = hash(original) === plan.digest ? original : assemble(original, plan.body);
  if (hash(markdown) !== plan.digest) throw new Error("README changed. Refresh the preview.");
  validate(plan.description);
  log(ui.row("success", "Local copy", saveLocalReadme(root, name, markdown)));
  const changeFile = original !== markdown;
  const changeDescription = !readmeOnly && description !== plan.description;
  if (!changeFile && !changeDescription) {
    log(ui.row("muted", "Unchanged", readmeOnly ? "README is up to date. About skipped." : "README and About are up to date."));
    return "unchanged";
  }
  if (plan.terms.length) log(ui.row("accent", "Terms", plan.terms.join(", ")));
  if (!readmeOnly) log(ui.row("accent", "About draft", plan.description));
  if (!apply) {
    log(ui.paint("title", "\nREADME preview\n", true));
    log(markdown);
    log(ui.row("warning", "To apply", "npm run sync -- " + name + " --apply"));
    return "previewed";
  }

  async function check(expected) {
    const latest = await api.getRepository(name);
    if (latest.id !== repo.id || latest.default_branch !== snap.base || latest.visibility !== "public" ||
        latest.archived || latest.fork || (!readmeOnly && (latest.description ?? "") !== description) ||
        (await api.snapshot(latest)).default_branch !== expected) {
      throw new Error("GitHub changed during the update. Refresh the preview.");
    }
  }
  await check(snap.default_branch);
  if (changeFile) {
    plan.committed = await api.commitReadme(snap, path, markdown, readme?.sha);
    save(plan);
    log(ui.row("success", "Committed", "README  " + plan.committed));
  }
  if (changeDescription) {
    try {
      if (changeFile) await check(plan.committed);
      await api.updateDescription(snap, plan.description);
      log(ui.row("success", "Updated", "GitHub About description"));
    } catch (error) {
      const reason = error.status === 403 && /resource not accessible/i.test(error.message)
        ? "GitHub denied the token access to About. Use --readme-only or check Administration write permission."
        : error.message;
      const failure = new Error((changeFile ? "README committed." : "README already current.") +
        " About update failed. " + reason, { cause: error });
      failure.aboutFailed = true;
      throw failure;
    }
  }
  save({ ...plan, done: true });
  return "updated";
}

