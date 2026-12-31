import { scan, showProgress } from "./scan.js";
import { themeFor, outcomes } from "./terminal.js";
import { syncRepository } from "./sync.js";
import * as github from "./github.js";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWriter } from "./orchestrator.js";
import { analyze, assess, begin, end, promptFor, redact, serialize, selection } from "./analysis.js";
import { assemble, diff, draftStore, managed } from "./drafts.js";

function eligible(repo) {
  return !repo.private && repo.visibility === "public" && !repo.fork && !repo.archived &&
    repo.name.toLowerCase() !== repo.owner.login.toLowerCase();
}

export async function run(args, {
  api = github, root = fileURLToPath(new URL("../", import.meta.url)),
  env = process.env, writerFactory = createWriter, log = console.log, progress = showProgress, nested = false,
} = {}) {
  const ui = themeFor(log);
  const readmeOnly = args[0] === "sync" && args.includes("--readme-only");
  const [mode = "scan", target, approval, ...extra] = readmeOnly
    ? args.filter(arg => arg !== "--readme-only") : args;
  const sync = mode === "sync";
  const name = sync && target === "--all" ? undefined : target;
  if (!["scan", "analyze", "draft", "preview", "publish", "sync"].includes(mode) ||
      (!["scan", "draft"].includes(mode) && !target) || (name && !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(name)) ||
      (mode === "publish" ? !/^[a-f0-9]{64}$/.test(approval ?? "") : approval !== undefined && !(sync && approval === "--apply")) ||
      (readmeOnly && approval !== "--apply") || extra.length) {
    throw new Error("Use scan|draft [owner/repo], analyze|preview owner/repo, publish owner/repo REVIEW_HASH or sync OWNER/REPO|--all [--apply [--readme-only]]");
  }
  const store = name && !sync && draftStore(root, name);
  if (mode === "preview") {
    const { markdown, revision } = store.review();
    log(ui.header("Draft preview") + "  " + name + "\n");
    log(markdown);
    log(ui.row("muted", "Base", store.meta.base + "  " + store.meta.sha));
    log(ui.row("muted", "File", store.meta.path));
    log(ui.paint("warning", "\nOpen a pull request after reviewing this draft", true));
    log(ui.paint("accent", "  npm run publish -- " + name), revision);
    return;
  }
  if (!env.GITHUB_TOKEN) throw new Error("Set GITHUB_TOKEN in .env");
  if (!nested && !["scan", "analyze"].includes(mode)) {
    const title = sync ? "Sync" : mode === "draft" ? "Draft" : "Publish";
    log(ui.header(title) + "  " + (name ?? "All eligible repositories"));
    if (sync) {
      const apply = approval === "--apply";
      const action = readmeOnly ? "Default branch README only" : "Default branch README and About description";
      log(ui.row(apply ? "warning" : "accent", apply ? "Live update" : "Preview", apply ? action : "No GitHub writes"));
    }
  }
  const pool = sync || (mode === "draft" && !name) ? writerFactory(env, log) : null;
  if (mode === "scan") progress("Loading GitHub repositories...");
  let repos;
  try {
    repos = name ? [await api.getRepository(name)] : await api.getAllRepositories();
  } finally {
    if (mode === "scan") progress("");
  }
  if (name && (repos[0].owner.login + "/" + repos[0].name !== name || !eligible(repos[0]))) {
    throw new Error("Use the exact owner/name of a public, active, non-fork, non-profile repository");
  }
  const targets = repos.filter(eligible);
  if (mode === "scan") return scan(targets, api, log, progress);
  if (sync) {
    const options = { api, root, writer: pool, apply: approval === "--apply", readmeOnly, log };
    if (!name) return syncBatch(targets, options);
    return syncRepository({ ...options, repo: targets[0] });
  }
  for (const [index, repo] of targets.entries()) {
    if (!name) {
      const fullName = repo.owner.login + "/" + repo.name;
      log(ui.repository(index + 1, targets.length, fullName));
      try {
        await run(["draft", fullName], { api, root, env, writerFactory: () => pool, log, nested: true });
      } catch (error) {
        if (!manualReview(error)) throw error;
        log(ui.row("warning", "Review", manualReview(error)));
      }
      continue;
    }
    const snap = await api.snapshot(repo);
    const readme = await api.getReadme(snap);
    const original = readme?.content ?? "";
    const path = readme?.path ?? "README.md";
    if (!/^(?:\.github\/|docs\/)?readme(?:\.md|\.markdown)?$/i.test(path)) {
      throw new Error("Only Markdown or extensionless README files are supported");
    }
    const { before, after, supplemental } = managed(original);
    if (mode === "publish") {
      const { markdown, revision } = store.review();
      if (approval !== revision) throw new Error("Draft changed or approval missing. Preview again.");
      if (store.meta.sha !== snap.default_branch || store.meta.base !== snap.base || store.meta.path !== path) {
        throw new Error("Repository changed. Run draft and preview again.");
      }
      const updated = managed(markdown);
      if (!markdown.includes(begin) || updated.before !== before ||
          updated.after !== (after || "\n") || !markdown.split(begin)[1].split(end)[0].trim()) {
        throw new Error("Only edit content between the RepoDoc markers");
      }
      const url = await api.openPullRequest(snap, path, markdown, revision);
      log(ui.paint("success", url, true));
      return;
    }
    if (mode === "draft" && store.cached && store.meta.sha === snap.default_branch &&
        store.meta.base === snap.base) {
      log(ui.row("muted", "Cached", store.file));
      return;
    }
    const result = assess(original);
    if (mode === "draft" && result.status === "adequate" && !original.includes(begin)) {
      log(ui.row("success", "Unchanged", "README already covers the basics."));
      return;
    }
    const tree = await api.getRepositoryFiles(snap);
    const entry = tree.find(f => f.path === path);
    if (mode === "draft" && (entry?.mode === "120000" || (!!entry !== !!readme))) {
      throw new Error("README path is ambiguous or a symbolic link. Review manually.");
    }
    const { current, changed } = diff(store.meta?.files, selection(tree).files);
    if (mode === "draft" && store.matches(original) && changed.every(file => file === path)) {
      log(ui.row("success", "Unchanged", "Generated README is current."));
      return;
    }
    const data = await analyze(repo, tree, file => api.getFileContent(snap, file), original,
      store.meta ? { count: changed.length, paths: changed.slice(0, 30) } : "First analysis");
    if (mode === "analyze") {
      log(serialize(data));
      return;
    }
    const prompt = promptFor(data, supplemental);
    const writer = writerFactory(env, log);
    const markdown = assemble(original, await writer.generate(prompt, { supplemental }));
    log(ui.row("success", "Saved", store.save(snap, path, current, markdown)));
    log(ui.row("accent", "Review", "npm run preview -- " + name));
  }
}


function manualReview(error) {
  if (/Git Repository is empty/i.test(error.message)) return "Empty repository. Add a first commit with project files before syncing.";
  if (/Expected UTF-8/.test(error.message)) return "The README contains invalid UTF-8 or null bytes. Inspect it and save as UTF-8.";
  if (/unsupported encoding|Only Markdown|Invalid RepoDoc|ambiguous/.test(error.message)) return error.message;
}

function stopBatch(error) {
  const cause = error.cause ?? error;
  return cause.fatal || cause.status === 401 || cause.status === 429 ||
    (cause.status === 403 && (cause.response?.headers?.["x-ratelimit-remaining"] === "0" ||
      /rate limit/i.test(cause.message))) ||
    ["ENOSPC", "EROFS", "EACCES"].includes(cause.code);
}

async function syncBatch(targets, options) {
  const { log } = options;
  const ui = themeFor(log);
  const totals = { updated: 0, previewed: 0, unchanged: 0, partial: 0, skipped: 0, failed: 0 };
  const problems = [];
  for (const [i, repo] of targets.entries()) {
    const name = repo.owner.login + "/" + repo.name;
    log(ui.repository(i + 1, targets.length, name));
    try {
      const outcome = await syncRepository({ ...options, repo });
      totals[outcome]++;
    } catch (error) {
      const manual = manualReview(error);
      const outcome = error.aboutFailed ? "partial" : manual ? "skipped" : "failed";
      totals[outcome]++;
      const reason = redact(manual || error.message).replace(/[\x00-\x1f\x7f]/g," ").slice(0,500);
      problems.push({ name, outcome, reason });
      log(ui.row(outcomes[outcome], manual ? "Review" : error.aboutFailed ? "Partial" : "Failed", reason));
      if (stopBatch(error)) {
        log(ui.row("error", "Stopped", (targets.length - i - 1) + " repositories remaining."));
        break;
      }
    }
  }
  log(ui.summary(totals));
  if (problems.length) {
    log(ui.paint("warning", "\nNeeds attention", true));
    for (const { name, outcome, reason } of problems) {
      log(ui.row(outcomes[outcome], outcome.toUpperCase(), name + " - " + reason));
    }
  }
  const folder = join(options.root, ".repodoc");
  const file = join(folder, "last-sync.json");
  const remaining = targets.length - Object.values(totals).reduce((sum, count) => sum + count, 0);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, JSON.stringify({ time: new Date(), apply: options.apply,
      readmeOnly: options.readmeOnly, totals, remaining, problems }, null, 2));
    log("\n" + ui.row("accent", "Sync report", file));
  } catch (error) {
    log(ui.row("warning", "Report", "Could not save the batch report. " + error.code));
  }
  return totals;
}
