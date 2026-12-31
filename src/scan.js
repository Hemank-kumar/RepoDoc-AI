import { assess } from "./analysis.js";
import { createTheme, themeFor } from "./terminal.js";

const labels = {
  title: "a project title",
  overview: "an overview",
  setup: "setup instructions",
  usage: "usage instructions",
  examples: "code examples",
};
const list = new Intl.ListFormat("en", { type: "conjunction" });
const fullName = repo => repo.owner.login + "/" + repo.name;

export function showProgress(message, stream = process.stderr) {
  if (!stream.isTTY || process.env.TERM === "dumb") return;
  stream.cursorTo(0);
  stream.clearLine(0);
  if (message) {
    const text = message.slice(0, Math.max(0, (stream.columns ?? 80) - 1));
    stream.write(createTheme(stream).paint("accent", text, true));
  }
}

export async function scan(repos, api, log, progress = showProgress) {
  const ui = themeFor(log);
  if (!repos.length) {
    log(ui.row("warning", "Skipped", "No eligible public repositories found. Forks, archives and profile repositories are skipped."));
    return;
  }
  const create = [], improve = [], review = [], adequate = [], failed = [];
  const owner = repos[0].owner.login;
  const sameOwner = repos.every(repo => repo.owner.login === owner);
  let suggested;
  let stopped;
  try {
    for (const [index, repo] of repos.entries()) {
      const name = sameOwner ? repo.name : fullName(repo);
      progress("Checking README " + (index + 1) + "/" + repos.length + "   " + name);
      try {
        const readme = await api.getReadme(repo);
        const { status, missing } = assess(readme?.content);
        if (status === "missing or empty") {
          create.push(name + (readme ? " (empty)" : ""));
          suggested ??= fullName(repo);
        } else {
          const gaps = list.format(missing.map(key => labels[key]));
          if (status === "needs work") {
            improve.push(name + " - Add " + gaps + ".");
            suggested ??= fullName(repo);
          } else {
            adequate.push(name + (gaps ? " - Optional improvement: add " + gaps + "." : ""));
          }
        }
      } catch (error) {
        if (/Expected UTF-8/.test(error.message)) {
          review.push(name + " - Check the README for invalid characters and save it as UTF-8.");
        } else if (/unsupported encoding/.test(error.message)) {
          review.push(name + " - Check the README size and file encoding.");
        } else {
          failed.push(name + " - " + (error.status ? "GitHub returned HTTP " + error.status : "Could not read the README") + ".");
          process.exitCode = 1;
          if ([403, 429].includes(error.status)) {
            stopped = "Scan stopped. Check GitHub permissions and rate limits before retrying.";
            break;
          }
        }
      }
    }
  } finally {
    progress("");
  }

  const checked = create.length + improve.length + adequate.length + review.length;
  const lines = [
    ui.header("README scan" + (sameOwner ? " for " + owner : "")),
    checked + " of " + repos.length + " checked. No files changed.",
  ];
  if (stopped) lines.push(ui.paint("error", stopped, true));
  for (const [heading, rows, tone] of [
    ["Missing or empty READMEs", create, "warning"],
    ["Suggested updates", improve, "accent"],
    ["Manual review", review, "warning"],
    ["Could not check", failed, "error"],
    ["Meets the basic checks", adequate, "success"],
  ]) {
    if (rows.length) lines.push("", ui.paint(tone, heading + " (" + rows.length + ")", true),
      ...rows.map(row => "  " + ui.paint(tone, "-") + " " + row));
  }
  if (suggested && !stopped) {
    lines.push("", ui.paint("title", "Generate one local draft with Gemini", true),
      ui.paint("accent", "  npm run draft -- " + suggested));
  }
  log(lines.join("\n"));
}

