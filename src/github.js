import { Octokit } from "@octokit/rest";
import "dotenv/config";
import { Buffer, isUtf8 } from "node:buffer";
import { createTheme } from "./terminal.js";

const octokit = new Octokit({
  auth: process.env.GITHUB_TOKEN,
  request: { fetch: (...args) => globalThis.fetch(...args), timeout: 30000 },
  log: {
    debug() {}, info() {}, error() {},
    warn: (...args) => console.warn(createTheme(process.stderr).row("warning", "GitHub", args.join(" "))),
  },
});

function repository(repo) {
  return { owner: repo.owner.login, repo: repo.name };
}

export async function getAuthenticatedUser() {
  return (await octokit.rest.users.getAuthenticated()).data;
}

export function getAllRepositories() {
  return octokit.paginate(octokit.rest.repos.listForAuthenticatedUser, {
    affiliation: "owner",
    per_page: 100,
  });
}

function decodeText(data, readmeName) {
  if (data.type !== "file") throw new Error("Expected a regular file");
  if (data.encoding !== "base64" || typeof data.content !== "string") {
    throw new Error("File too large or unsupported encoding");
  }
  const bytes = Buffer.from(data.content, "base64");
  // Some README generators transcode the two bytes of a UTF-16LE BOM
  // into replacement characters. Only recover an unambiguous title.
  if (readmeName && bytes.length % 2 === 0) {
    const prefix = bytes.subarray(0, 6).toString("hex");
    const offset = prefix.startsWith("fffe") ? 2 : prefix === "efbfbdefbfbd" ? 6 : 0;
    if (offset) {
      const title = bytes.subarray(offset).toString("utf16le");
      if (title.trim() === "# " + readmeName) return title;
    }
  }
  if (!isUtf8(bytes) || bytes.includes(0)) {
    throw new Error("Expected UTF-8 text");
  }
  return bytes.toString("utf8");
}

export async function getReadme(repo) {
  try {
    const { data } = await octokit.rest.repos.getReadme({
      ...repository(repo),
      ref: repo.default_branch,
    });
    return { content: decodeText(data, repo.name), sha: data.sha, path: data.path };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function getRepositoryFiles(repo) {
  const { data } = await octokit.rest.git.getTree({
    ...repository(repo),
    tree_sha: repo.tree ?? repo.default_branch,
    recursive: "1",
  });
  if (data.truncated) throw new Error("GitHub returned an incomplete file tree");
  return data.tree.filter(item => item.type === "blob");
}

export async function getFileContent(repo, path) {
  if (typeof path !== "string" || !path.trim()) {
    throw new TypeError("A file path is required");
  }
  const { data } = await octokit.rest.repos.getContent({
    ...repository(repo),
    path,
    ref: repo.default_branch,
  });
  return decodeText(data);
}

export async function getRepository(fullName) {
  const [owner, repo] = fullName.split("/");
  return (await octokit.rest.repos.get({ owner, repo })).data;
}

export async function commitReadme(repo, path, markdown, sha) {
  const { data } = await octokit.rest.repos.createOrUpdateFileContents({
    ...repository(repo), path, branch: repo.base,
    message: "docs: improve README for " + repo.name,
    content: Buffer.from(markdown, "utf8").toString("base64"),
    ...(sha ? { sha } : {}),
  });
  return data.commit.sha;
}

export async function updateDescription(repo, description) {
  await octokit.rest.repos.update({ ...repository(repo), description });
}

export async function snapshot(repo) {
  const { data } = await octokit.rest.repos.getCommit({
    ...repository(repo), ref: repo.default_branch, per_page: 1,
  });
  return { ...repo, base: repo.default_branch, default_branch: data.sha, tree: data.commit.tree.sha };
}

export async function openPullRequest(repo, path, markdown, revision) {
  const params = repository(repo);
  const branch = "repodoc/readme-" + revision.slice(0, 16);
  const head = params.owner + ":" + branch;
  const { git, pulls } = octokit.rest;
  const existing = await pulls.list({ ...params, state: "open", head, base: repo.base });
  if (existing.data.length) return existing.data[0].html_url;

  const { data: tree } = await git.createTree({
    ...params, base_tree: repo.tree, tree: [{ path, mode: "100644", type: "blob", content: markdown }],
  });
  const title = "docs: update README for " + repo.name;
  const { data: commit } = await git.createCommit({
    ...params, message: title, tree: tree.sha, parents: [repo.default_branch],
  });
  try {
    await git.createRef({ ...params, ref: "refs/heads/" + branch, sha: commit.sha });
  } catch (error) {
    if (error.status !== 422) throw error;
    // Resume when an earlier run created the branch but failed to create the PR.
    const { data } = await octokit.rest.repos.getCommit({ ...params, ref: branch });
    if (data.commit.tree.sha !== tree.sha || data.parents.length !== 1 ||
        data.parents[0].sha !== repo.default_branch) throw error;
  }
  const { data } = await pulls.create({
    ...params, title, head: branch, base: repo.base,
    body: "README draft generated with RepoDoc AI. Please verify examples and setup instructions before merging.",
  });
  return data.html_url;
}

