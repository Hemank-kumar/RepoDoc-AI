import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "./src/cli.js";

import { analyze, assess, promptFor, redact, selection } from "./src/analysis.js";
import { assemble, draftStore, managed, diff } from "./src/drafts.js";

const repo = { owner: {login:"alice"}, name:"demo", visibility:"public", default_branch:"main" };
const env = { GITHUB_TOKEN:"mock", GEMINI_API_KEY:"mock", GEMINI_MODEL:"gemini-test" };
const files = ["src/app.js", "package.json", ".env", "src/credentials.js", "node_modules/a.js"]
  .map((path, i) => ({path, type:"blob", mode:"100644", size:500, sha:String(i)}));

test("sampling and prompt use redacted, bounded evidence", async () => {
  assert.deepEqual(selection(files).chosen.map(f => f.path), ["package.json","src/app.js"]);
  const read = path => path === "package.json"
    ? '{"dependencies":{"express":"1"},"scripts":{"test":"secret command"}}'
    : "const password = 'leak';\napp.post('/orders', handler)\nconst p = process.env.PORT";
  const data = await analyze(repo, files, read, "ghp_01234567890123456", []);
  assert.deepEqual(data.environmentNames, ["PORT"]);
  assert.deepEqual(data.frameworks, ["express"]);
  assert.match(data.routeCandidates[0], /POST \/orders/);
  const prompt = promptFor(data, false, 20000);
  assert.match(prompt, /Never invent features/);
  assert.doesNotMatch(prompt, /leak|secret command|ghp_012345/);
  assert.ok(Buffer.byteLength(prompt) <= 19968);
  assert.throws(() => promptFor(data, false, 100), /budget/);
  assert.doesNotMatch(redact("postgres://db:abc@host\nBearer xyz"), /abc|xyz/);
});

test("quality checks, incremental file comparison and managed text preservation", () => {
  assert.equal(assess("# demo").status, "needs work");
  assert.equal(assess("# Demo\n" + "a".repeat(60) + "\n## Installation\n## Usage").status, "adequate");
  const original = "# Old\n![custom](pic.png)";
  const first = assemble(original, "## Usage\nhello");
  const updated = assemble(first + "Credits", "## Usage\nnew");
  assert.ok(updated.startsWith(original));
  assert.ok(updated.endsWith("Credits"));
  assert.doesNotMatch(updated,/hello/);
  assert.throws(() => managed("<!-- repodoc:start -->"), /markers/);
  assert.throws(() => assemble("", "# Demo\n~~~sh\nabc"), /fence/);
  assert.throws(() => assemble("", "# Demo\napi_key = 'hidden'"), /credential/);
  assert.deepEqual(diff({a:"1",b:"2"}, [{path:"a",sha:"3"},{path:"c",sha:"4"}]).changed, ["a","b","c"]);
});

test("offline CLI through both SDKs, cache, preview, approval and pull request", async t => {
  const root = mkdtempSync(join(tmpdir(), "repodoc-test-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const name = "alice/demo";
  const logs = [], writes = [];
  let sha = "a".repeat(40), geminiCalls = 0;
  const context = { root, env, log: (...args) => logs.push(args) };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    const json = Response.json.bind(Response);
    
    if (path.endsWith(":generateContent")) {
      const text = [JSON.stringify({sections:["Overview"],gaps:[]}),"# Demo\nExample usage", JSON.stringify({approved:true,issues:[]})][geminiCalls++];
      return json({candidates:[{finishReason:"STOP",content:{parts:[{text}]}}]});
    }
    if (init.method === "POST") {
      writes.push([path,JSON.parse(init.body)]);
      if (path.endsWith("/pulls")) return json({ html_url:"mock-pr" });
      return json({sha:"new"});
    }
    if (path.endsWith("/alice/demo")) return json(repo);
    if (path.endsWith("/commits/main")) return json({sha,commit:{tree:{sha:"tree"}}});
    if (path.endsWith("/readme")) return json({message:"missing"}, {status:404});
    if (path.endsWith("/git/trees/tree")) return json({tree:files});
    if (path.includes("/contents/")) return json({type:"file", encoding:"base64", content:"e30="});
    if (path.endsWith("/pulls")) return json([]);
    throw new Error("Unexpected URL " + url);
  });
  await run(["scan",name], context);
  await run(["analyze",name], context);
  assert.equal(geminiCalls,0);
  await run(["draft",name], context);
  await run(["draft",name], context);
  assert.equal(geminiCalls,3);
  await run(["preview",name],context);
  const old = logs.at(-1).at(-1);
  const store = draftStore(root,name);
  writeFileSync(store.file, store.review().markdown.replace("Example","Edited"));
  await assert.rejects(run(["publish",name,old],context),/approval/);
  const revision = store.review().revision;
  sha = "b".repeat(40);
  await assert.rejects(run(["publish",name,revision],context),/Repository changed/);
  assert.equal(writes.length,0);
  sha = "a".repeat(40);
  await run(["publish",name,revision],context);
  assert.deepEqual(writes.map(([path]) => path.split("/").at(-1)), ["trees","commits","refs","pulls"]);
  assert.match(writes[0][1].tree[0].content,/Edited/);
  assert.equal(writes[0][1].tree[0].path,"README.md");
  assert.equal(writes[3][1].base,"main");
  assert.match(writes[3][1].head,/^repodoc\//);
  assert.equal(logs.at(-1)[0],"mock-pr");
});

test("batch skips private, archived and adequate repositories and preserves custom docs", async t => {
  const root = mkdtempSync(join(tmpdir(), "repodoc-batch-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const name = "alice/demo";
  let sha = "1".repeat(40), generations = 0;
  let text = "# My project\n![Screenshot](assets/screen.png)";
  const api = {
    getAllRepositories: () => [repo, {...repo, private:true}, {...repo, archived:true}, {...repo, name:"complete"}],
    getRepository: input => ({...repo, name:input.split("/")[1]}),
    snapshot: r => ({...r, base:"main", default_branch:sha}),
    getReadme: r => ({path:"README.md",content:r.name === "complete"
      ? "# Done\n" + "a".repeat(55) + "\n## Setup\n## Usage" : text}),
    getRepositoryFiles: () => [{path:"README.md",sha,mode:"100644"}],
  };
  const context = {root, env, api, log() {}, writerFactory: () => ({
    generate(prompt) {
      assert.match(prompt,/Managed-section mode/);
      generations++;
      return "## Basic usage\nSee [guide](docs/this-is-a-long-documentation-path-for-contributors.md)";
    },
  })};
  await run(["draft"],context);
  const draft = draftStore(root,name).review().markdown;
  assert.ok(draft.startsWith(text));
  text = draft;
  sha = "2".repeat(40);
  await run(["draft"],context);
  assert.equal(generations,1);
});

test("scan groups actionable results and clears progress without making drafts", async () => {
  const repos = ["empty", "short", "broken", "good", "fork"].map(name =>
    ({...repo, name, fork: name === "fork"}));
  const api = {
    getAllRepositories: () => repos,
    getReadme(item) {
      if (item.name === "empty") return null;
      if (item.name === "short") return {content:"# Short"};
      if (item.name === "broken") throw new Error("Expected UTF-8 text");
      return {content:"# Good\n" + "a".repeat(60) + "\n## Setup\n## Usage"};
    },
  };
  const logs = [], progress = [];
  await run([], {api, env, log: text => logs.push(text), progress: line => progress.push(line)});
  assert.equal(logs.length, 1);
  assert.match(logs[0], /4 of 4 checked/);
  assert.match(logs[0], /Missing or empty READMEs \(1\)\n  - empty\n/);
  assert.match(logs[0], /short - Add an overview/);
  assert.match(logs[0], /broken - Check the README/);
  assert.match(logs[0], /good - Optional improvement/);
  assert.match(logs[0], /npm run draft -- alice\/empty/);
  assert.equal(progress.at(-1), "");
  assert.match(progress.at(-2), /4\/4 .*good/);
  assert.doesNotMatch(logs[0], /fork/);
});

test("scan explains when no repositories qualify", async () => {
  const logs = [];
  await run([], {env, api:{getAllRepositories: () => []}, log: text => logs.push(text)});
  assert.match(logs[0], /No eligible/);
  assert.doesNotMatch(logs[0], /npm run draft/);
});

test("sync previews, reuses verified output, commits once and resumes an About failure", async t => {
  const root = mkdtempSync(join(tmpdir(), "repodoc-sync-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  let sha = "initial", description = "Old", original = "# Demo\nCustom notes";
  let deny = true, calls = 0;
  const writes = [];
  const name = "alice/demo";
  const api = {
    getRepository: () => ({ ...repo, description, language:"JavaScript" }),
    snapshot: r => ({...r, base:"main", default_branch:sha}),
    getReadme: () => ({content:original, path:"docs/README.md", sha:"blob"}),
    getRepositoryFiles: () => [{path:"docs/README.md",sha:"blob", mode:"100644"}],
    commitReadme(snap,path,text,blob) {
      assert.equal(path,"docs/README.md");
      assert.equal(blob,"blob");
      assert.ok(text.startsWith("# Demo\nCustom notes"));
      original = text;
      writes.push("commit");
      return sha = "updated";
    },
    updateDescription(snap,text) {
      if (deny) throw new Error("permission denied");
      description = text;
      writes.push("about");
    },
  };
  const options = {root,env,api,log() {},writerFactory: () => ({
    generate(task,config) {
      assert.ok(config.includeDescription);
      assert.match(task,/JavaScript/);
      calls++;
      return {markdown:"## Usage\nJavaScript demo",description:"A JavaScript demo"};
    }
  })};
  await assert.rejects(run(["sync","--apply"],options),/Use scan/);
  await run(["sync",name],options);
  assert.deepEqual(writes,[]);
  description = "Changed by the maintainer";
  await assert.rejects(run(["sync",name,"--apply"],options),/Stale preview/);
  assert.deepEqual(writes,[]);
  description = "Old";
  await assert.rejects(run(["sync",name,"--apply"],options),/README committed/);
  deny = false;
  await run(["sync",name,"--apply"],options);
  await run(["sync",name,"--apply"],options);
  assert.deepEqual(writes,["commit","about"]);
  assert.equal(calls,1);
});

test("sync uses verified Markdown and description for a missing README through both SDKs", async t => {
  const root = mkdtempSync(join(tmpdir(), "repodoc-sync-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const pair = {markdown:"# Demo\nA React app",description:"A React app"};
  const answers = [{sections:["Overview"],gaps:[]},pair,{approved:true,issues:[]}];
  const writes = [];
  let sha = "base";
  t.mock.method(globalThis,"fetch",async (url,init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith(":generateContent")) {
      if (answers.length === 1) assert.match(init.body,/A React app/);
      return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(answers.shift())}]}}]});
    }
    if (init.method === "PUT") {
      assert.match(path,/contents\/README.md$/);
      writes.push(JSON.parse(init.body));
      return Response.json({commit:{sha:sha="new"}});
    }
    if (init.method === "PATCH") {
      writes.push(JSON.parse(init.body));
      return Response.json({});
    }
    if (path.endsWith("/user/repos")) return Response.json([repo,{...repo,private:true}]);
    if (path.endsWith("/alice/demo")) return Response.json(repo);
    if (path.endsWith("/commits/main")) return Response.json({sha,commit:{tree:{sha:"tree"}}});
    if (path.endsWith("/readme")) return Response.json({message:"missing"},{status:404});
    if (path.endsWith("/git/trees/tree")) return Response.json({tree:[files[1]]});
    if (path.endsWith("/contents/package.json")) return Response.json({type:"file", encoding:"base64",
      content:Buffer.from('{"dependencies":{"react":"1"}}').toString("base64")});
    throw new Error("Unexpected URL " + url);
  });
  await run(["sync","--all","--apply"],{root,env,log() {}});
  assert.equal(writes.length,2);
  assert.equal(writes[0].branch,"main");
  assert.equal(writes[0].sha,undefined);
  assert.match(Buffer.from(writes[0].content,"base64").toString(),/A React app/);
  assert.deepEqual(writes[1],{description:pair.description});
});


test("batch keeps going after About denial and README rejection, and saves full Markdown first", async t => {
  const root = mkdtempSync(join(tmpdir(), "repodoc-continue-"));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const folder = join(root, "drafts","sync");
  const files = new Map(), commits = [], logs = [];
  const targets = ["alpha","beta","gamma"].map(name=>({...repo,name}));
  const denied = () => Object.assign(new Error("Resource not accessible by personal access token"), {status:403});
  const api = {
    getAllRepositories: () => targets,
    getRepository: name => targets.find(r=>name==="alice/"+r.name),
    snapshot: r=>({...r,base:"main",default_branch:files.has(r.name)?"new":"old"}),
    getRepositoryFiles: () => [{path:"README.md",sha:"blob",mode:"100644"}],
    getReadme: r=>({path:"README.md",content:files.get(r.name)??"# Handwritten",sha:"blob"}),
    commitReadme(r,path,markdown) {
      const local = readdirSync(folder).find(f=>f.startsWith("alice--"+r.name+"--"));
      assert.equal(readFileSync(join(folder,local),"utf8"),markdown);
      if(r.name==="beta") throw denied();
      files.set(r.name,markdown);
      commits.push(r.name);
      return "new";
    },
    updateDescription(r) { if(r.name==="alpha") throw denied(); }
  };
  const opts={api,root,env,log:(...parts)=>logs.push(parts.join(" ")),writerFactory:()=>({
    generate:()=>({markdown:"## Usage\nExample",description:"An example"})
  })};
  const result=await run(["sync","--all","--apply"],opts);
  assert.deepEqual(commits,["alpha","gamma"]);
  assert.equal(result.partial,1);
  assert.equal(result.failed,1);
  assert.equal(result.updated,1);
  assert.match(logs.join(" "),/Sync summary/);
  assert.equal(readdirSync(folder).length,3);
  const first=join(folder,readdirSync(folder)[0]);
  writeFileSync(first,"local edits");
  await run(["sync","alice/alpha","--apply","--readme-only"],opts);
  assert.equal(readFileSync(first,"utf8"),"local edits");
  assert.equal(readdirSync(folder).length,4);
  assert.deepEqual(commits,["alpha","gamma"]);
});

test("README-only batch never patches About and stops on shared rate limits",async t=>{
  const root=mkdtempSync(join(tmpdir(),"repodoc-readme-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let sha="old",about=0;
  const api={
    getAllRepositories:()=>[repo,{...repo,name:"another"}],
    getRepository:()=>repo,
    snapshot:r=>({...r,base:"main",default_branch:sha}),
    getReadme:()=>null,
    getRepositoryFiles:()=>[],
    commitReadme:()=>sha="new",
    updateDescription:()=>about++,
  };
  const opts={root,api,env,log(){},writerFactory:()=>({generate:()=>({markdown:"# Demo\nExample",description:"Demo"})})};
  await run(["sync","alice/demo","--apply","--readme-only"],opts);
  assert.equal(about,0);
  assert.equal(sha,"new");
  let attempts=0;
  api.snapshot=()=>{attempts++; throw Object.assign(new Error("Rate limit exceeded"),{status:403})};
  const result=await run(["sync","--all","--apply"],opts);
  assert.equal(result.failed,1);
  assert.equal(attempts,1);
});

test("README examples pass without allowing actual credentials or active markup", () => {
  const text = [
    '# Demo',
    'const char* password = "YOUR_WIFI_PASSWORD";',
    '- **jsonwebtoken:** signs a bearer token for login',
    '# SERVICE_API_KEY=your_key_here',
    '# SERVICE_API_KEY=abc123...',
    'Include the component `<Script id="theme" strategy="beforeInteractive">`.'
  ].join("\n");
  assert.ok(assemble(text,"## Usage\nDemo").startsWith(text));
  assert.match(redact(text),/REDACTED/);
  for(const invalid of ['password = "actual-value"', "Bearer abc123", "API_KEY=your_key_here_more", '<Script id="theme">']) {
    assert.throws(()=>assemble(text+"\n"+invalid,"## Usage\nDemo"),/credential|Unsafe/);
  }
});

test("empty repo is skipped and redacted reasons appear in the batch report", async t => {
  const root=mkdtempSync(join(tmpdir(),"repodoc-report-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const logs=[];
  const api={
    getAllRepositories:()=>[repo,{...repo,name:"second"}],
    snapshot(r) {
      if (r.name==="demo") throw Object.assign(new Error("Git Repository is empty."),{status:409});
      throw new Error("Cannot prepare prompt.\nAPI_KEY=private-material");
    }
  };
  const result=await run(["sync","--all"],{api,root,env,writerFactory:()=>({}),log:(...args)=>logs.push(args.join(" "))});
  assert.equal(result.skipped,1);
  assert.equal(result.failed,1);
  const report=readFileSync(join(root,".repodoc","last-sync.json"),"utf8");
  assert.match(report,/first commit/);
  assert.match(report,/Cannot prepare prompt/);
  assert.doesNotMatch(report + logs.join(" "),/private-material/);
});
