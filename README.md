# RepoDoc AI

RepoDoc AI is a Node.js CLI that scans public GitHub repositories for documentation gaps, drafts READMEs with Gemini and updates GitHub About descriptions. Three agent roles plan, write and review each proposal against evidence from the repository.

**[Interactive guide](guide.html)** · [Quick start](#quick-start) · [Commands](#commands) · [Configuration](#configuration) · [Architecture](#architecture) · [Troubleshooting](#troubleshooting)

Open `guide.html` locally in a browser to explore the workflows, try the README checks and build commands. The guide works offline. On GitHub, download the file to use its interactive features.

## Choose a workflow

| If you want to… | Start with | What happens |
| --- | --- | --- |
| Find projects that need documentation | `npm start` | Get a read-only report grouped by suggested action. |
| Review changes before publishing | [Draft and pull request](#review-through-a-pull-request) | Edit a local Markdown draft and open a PR for the exact version you reviewed. |
| Update documentation across repositories | [Direct sync](#direct-sync) | Preview README and About changes or apply them directly. Use `--readme-only` to leave About untouched. |

Handwritten README content stays outside the generated section. You can download or edit the complete Markdown files in `drafts/` and `drafts/sync/`.

## Quick start

Use Git, Node.js 24 and npm. If you already have a local checkout, run just `npm ci` in the project root.

```sh
git clone https://github.com/Hemank-kumar/RepoDoc-AI.git
cd RepoDoc-AI
npm ci
```

If you do not already have a `.env` file, copy [.env.example](.env.example) to `.env`. This command refuses to overwrite an existing file.

```sh
node -e "const fs=require('node:fs'); fs.copyFileSync('.env.example','.env',fs.constants.COPYFILE_EXCL)"
```

Set `GITHUB_TOKEN` in `.env` and run a read-only scan. No Gemini key is needed for this step.

```sh
npm start
```

The scan lists owned public repositories, skipping forks, archives and profile repositories whose names match their owners. It checks for a title, an overview, setup instructions, usage instructions and a fenced code example. Two or more missing checks trigger a suggestion to improve the README. These pattern checks can miss unconventional headings.

```text
RepoDoc AI  /  README scan for octo
3 of 3 checked. No files changed.

Missing or empty READMEs (1)
  - notes-api

Suggested updates (1)
  - calendar - Add usage instructions and code examples.

Meets the basic checks (1)
  - weather-cli

Generate one local draft with Gemini
  npm run draft -- octo/notes-api
```

Interactive terminals use teal for navigation, blue for Gemini roles, green for success, amber for warnings and coral for errors. Each status has a text label. Set `NO_COLOR=1` for plain text. Redirected output, analysis JSON and saved Markdown stay free of styling.

## Commands

Replace `octo/notes-api` with the exact GitHub owner and repository name. Commands run sequentially in batch mode.

| Goal | Command | Gemini | GitHub changes |
| --- | --- | --- | --- |
| Assess owned repositories | `npm start` | No | None |
| Inspect the evidence | `npm run analyze -- octo/notes-api` | No | None |
| Generate a local README | `npm run draft -- octo/notes-api` | On cache miss | None |
| Read a saved draft | `npm run preview -- octo/notes-api` | No | None |
| Submit a reviewed draft | `npm run publish -- octo/notes-api REVIEW_HASH` | No | Branch and pull request |
| Preview README and About | `npm run sync -- octo/notes-api` | On cache miss | None |
| Commit only the README | `npm run sync -- octo/notes-api --apply --readme-only` | On cache miss | Default branch only |
| Apply both updates | `npm run sync -- octo/notes-api --apply` | On cache miss | Default branch and About |

### Review through a pull request

Set `GEMINI_API_KEY`, then inspect the source sample before sending it to Gemini.

```sh
npm run analyze -- octo/notes-api
npm run draft -- octo/notes-api
npm run preview -- octo/notes-api
```

Draft mode skips adequate READMEs without RepoDoc markers. Running `npm run draft` without a target processes eligible owned repositories. Files are saved under `drafts/`. Edit only the generated section and preview again after any change.

The preview prints a publish command. Its review hash binds the exact draft text to the repository, file path, branch and base commit. It detects changes but does not authenticate the reviewer. Publishing opens a pull request on a separate branch. It never merges it or changes About.

### Direct sync

Sync also considers READMEs that pass the basic scan. It creates missing files, preserves handwritten sections and proposes a replacement About description. It selects up to six terms from the current language, frameworks and dependencies. If terms are available, the generated Markdown and description must each include a detected term. [GitHub supports searching descriptions and README text](https://docs.github.com/en/search-github/searching-for-repositories). Search placement is not guaranteed.

Preview the pair first. The preview uses a separate cache from the pull request workflow.

```sh
npm run sync -- octo/notes-api
```

**Adding `--apply` authorizes direct writes without a pull request or another prompt.** It can generate a proposal if there is no preview. Check the target, links, commands and proposed description first.

```sh
npm run sync -- octo/notes-api --apply
```

For a batch preview use `npm run sync -- --all`. To write across **all eligible owned repositories**, use `npm run sync -- --all --apply`. The batch can consume substantial quota. A later error does not roll back earlier updates.

**Only have Contents write permission?** Skip About updates and commit READMEs directly with this command.

```sh
npm run sync -- --all --apply --readme-only
```

Every verified sync proposal is also saved as a complete Markdown file in `drafts/sync/` before GitHub writes. The CLI prints the path. Identical versions are reused and local edits are preserved. These copies are exports. Editing one does not change the cached proposal. To publish edited Markdown, use the draft and pull request workflow.

The batch continues after repository-specific failures. A partial result means the README is current but the About update failed. The summary identifies repositories needing attention. Partial or failed results set a nonzero exit code. Shared rate limits, authentication failures and exhausted models can still stop the run.

Batch sync saves a summary and redacted error messages to `.repodoc/last-sync.json`. The next batch replaces the report. Empty repositories are skipped until there is a first commit to analyze. When a README contains only a UTF-16LE title matching the repository name, RepoDoc can recover that heading and use UTF-8 for the next update.

## Configuration

| Variable | When needed | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | GitHub operations | Token with access to the selected repositories |
| `GEMINI_API_KEY` | Draft or sync, unless a key list is set | Primary Gemini credential |
| `GEMINI_API_KEYS` | Optional | Comma-separated additional keys, deduplicated and rotated per attempt |
| `GEMINI_MODEL` | Optional | Preferred model ahead of the built-in fallbacks |
| `GEMINI_MODELS` | Optional | Comma-separated model IDs replacing the complete default order |

For fine-grained GitHub tokens, scope access to the repositories you intend to use. Start with read access to contents. Publishing requires [Contents write](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents) and [Pull requests write](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request). Direct sync needs Contents write for README commits and [Administration write](https://docs.github.com/en/rest/repos/repos#update-a-repository) for About updates. Branch protection still applies.

## Architecture

```mermaid
flowchart TD
    A[Select public repositories] --> B{Command}
    B -->|Scan| C[Check five README signals and report gaps]
    B -->|Analyze, draft or sync| D[Read default branch at a fixed commit]
    D --> E[Select files and redact evidence]
    E -->|Analyze| F[Print local evidence]
    E -->|Generation needed| G[Manager plans sections]
    G --> H[Generator writes candidate]
    H --> I{Verifier accepts?}
    I -->|First rejection| H
    I -->|Second rejection| J[Stop without saving candidate]
    I -->|Yes| K[Validate and preserve handwritten sections]
    K -->|Draft| L[Save local Markdown]
    L --> M[Preview and publish with review hash]
    M --> N[Branch and pull request]
    K -->|Sync| O[Cache README and About proposal]
    O -->|Apply only| P[Check snapshot and commit README]
    P --> Q[Update About if changed]
```

### How the project works

| Module | Responsibility |
| --- | --- |
| [Entry point](src/index.js) and [CLI](src/cli.js) | Parse commands, select targets, dispatch work and handle errors |
| [GitHub](src/github.js) | Use Octokit for pagination, file reads, snapshots, commits, metadata and pull requests |
| [Scanner](src/scan.js) | Display progress and group results by action |
| [Terminal theme](src/terminal.js) | Format status labels and summaries for interactive terminals and plain logs |
| [Analyzer](src/analysis.js) | Rank files, detect frameworks and route candidates, redact values and bound the prompt |
| [Writing instructions](src/readme-prompt.md) | Define evidence, formatting and preservation rules |
| [Orchestrator](src/orchestrator.js) | Coordinate the manager, generator, verifier and one possible revision |
| [Gemini client](src/gemini.js) | Rotate credentials and retry the current role on a fallback model |
| [Draft storage](src/drafts.js) | Compare file hashes, preserve manual content, validate Markdown and calculate review hashes |
| [Sync](src/sync.js) | Select search terms, cache paired output, check for conflicts and resume partial updates |

### Evidence and privacy

The analyzer samples up to eight source files or manifests of at most 64 KiB each. It favors manifests, entry points, routes and, in the draft workflow, changed files. Evidence can include up to 80 file paths, source excerpts, package metadata, symbols, workflow filenames, environment variable names, possible routes and existing README text.

The shared writing task is trimmed to 28,000 UTF-8 bytes before role instructions and review context. This is a size bound, not a token count. Static analysis can miss dynamic routes, authentication logic and runtime dependencies. RepoDoc does not execute remote code or test generated examples.

Hidden paths, symlinks, common build directories and typical secret filenames are excluded from source sampling. Pattern-based redaction can miss credentials. **Only use repositories whose sampled content you can share with the configured Gemini projects.** Keep `.env`, `drafts/` and `.repodoc/` private. All three are ignored by Git.

### Agents and model fallback

A manager proposes sections and identifies missing evidence. A generator writes the candidate. A separate verifier request checks the claims and format. All three roles may use the same model. A first-pass approval takes three requests. One revision and a second review bring the total to five before fallback attempts.

The default order is `gemini-3.5-flash-lite` then `gemini-3.1-flash-lite`. On a Gemini 404, 429 or 503, the client drops that model for the rest of the run and retries the unfinished step on the next model. Other request errors stop processing. There is no local quota counter. Keys in one project share [Google's rate limits](https://ai.google.dev/gemini-api/docs/rate-limits). Check [available limits](https://aistudio.google.com/rate-limit) and [model pricing](https://ai.google.dev/gemini-api/docs/pricing) before a batch.

### What changes on disk

- `drafts/` stores versioned Markdown. Existing handwritten text stays outside `<!-- repodoc:start -->` and `<!-- repodoc:end -->`. Later drafts replace the material inside the markers.
- `.repodoc/` stores draft metadata and file hashes. A repeat at the same commit can reuse a saved draft. A merged draft with no other tracked changes can skip generation.
- `.repodoc/sync/` stores the proposed body, description, source revision and commit state. Sync checks the current branch, repository identity and description before writing. The README commit and About update are separate operations.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Manual review or invalid UTF-8 | Inspect the original file and encoding. Check for binary content or malformed markers before retrying. |
| Stale draft or changed branch | Rerun draft and preview for a new review hash. For sync, rerun without `--apply`. |
| README committed but About failed | Check repository administration access, then retry the same sync command. A matching cached commit lets sync resume without writing the README twice. |
| Protected branch rejects a commit | Use draft, preview and publish for a pull request. Update About separately if needed. |
| Models exhausted | Check model availability and project quota. Wait for capacity or configure an available model, then rerun. |
| Verifier rejects twice | Inspect `analyze` output for missing evidence. No rejected candidate is saved. |

## Automated checks

[GitHub Actions](.github/workflows/check.yml) installs the locked dependencies, checks the entry point for syntax errors and loads the CLI modules on pushes and pull requests. A manual run can also scan a public repository. These checks don't call Gemini or publish updates.

## License and credits

[Package metadata](package.json) declares the ISC license and credits Hemank-kumar as package author.
