import test from "node:test";
import assert from "node:assert/strict";
import { createWriter } from "./src/orchestrator.js";
import { settings } from "./src/gemini.js";

test("GitHub text, directory, binary, missing and permission handling", async t => {
  process.env.GITHUB_TOKEN = "mock";
  let data, status = 200;
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(data, {status}));
  const { getFileContent, getReadme } = await import("./src/github.js");
  const repo = { owner: {login: "example"}, name: "demo", default_branch: "dev" };
  data = { type: "file", encoding: "base64", content: "aGk=", sha: "abc", path: "README.md" };
  assert.equal(await getFileContent(repo, "src/test.js"), "hi");
  assert.match(decodeURIComponent(mock.mock.calls[0].arguments[0]), /example\/demo\/contents\/src\/test.js\?ref=dev/);
  assert.deepEqual(await getReadme(repo), {content: "hi", sha: "abc", path: "README.md"});
  data.content = "AA==";
  await assert.rejects(getFileContent(repo, "bin"), /UTF-8/);
  data = [];
  await assert.rejects(getFileContent(repo, "dir"), /regular file/);
  data = {message: "missing"};
  status = 404;
  assert.equal(await getReadme(repo), null);
  await assert.rejects(getFileContent(repo, "missing"), {status});
  status = 403;
  await assert.rejects(getReadme(repo), {status});
});

const env = { GEMINI_API_KEY: "first", GEMINI_API_KEYS: "second,first",
  GEMINI_MODELS: "gemini-primary,gemini-secondary" };
const plan = JSON.stringify({sections:["Overview"],gaps:[]});
const draft = "# Project\nOverview";
const approve = JSON.stringify({approved:true,issues:[]});
const reject = JSON.stringify({approved:false,issues:["Remove unsupported claim"]});

function simulate(t, responses) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({model: new URL(url).pathname.split("/").pop().split(":")[0],
      key: new Headers(init.headers).get("x-goog-api-key"), body: init.body});
    const text = responses.shift();
    if (typeof text === "number") {
      return Response.json({error:{code:text,message:"Unavailable"}},{status:text});
    }
    return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text}]}}]});
  });
  return { calls, writer: createWriter(env, () => {}) };
}

test("one key is sufficient and model order can be overridden", () => {
  assert.throws(() => settings({}), /API_KEY/);
  assert.ok(settings({GEMINI_API_KEY:"one"}).models.length > 1);
  assert.deepEqual(settings(env).models, ["gemini-primary","gemini-secondary"]);
  assert.deepEqual(settings({GEMINI_API_KEYS:"a, b, a"}).keys, ["a","b"]);
});

test("429 resumes generation on fallback and rotates keys throughout a batch", async t => {
  const {calls,writer} = simulate(t, [plan,429,draft,approve,plan,draft,approve]);
  assert.equal(await writer.generate("task"),draft);
  assert.equal(await writer.generate("next"),draft);
  assert.deepEqual(calls.map(c => c.key), ["first","second","first","second","first","second","first"]);
  assert.deepEqual(calls.map(c => c.model), ["gemini-primary","gemini-primary",...Array(5).fill("gemini-secondary")]);
  assert.equal(calls[1].body,calls[2].body);
});

test("verifier can request one correction", async t => {
  const {calls,writer} = simulate(t,[plan,draft,reject,"# Revised\nText",approve]);
  assert.equal(await writer.generate("task"),"# Revised\nText");
  assert.match(calls[3].body,/Remove unsupported claim/);
});

test("a second rejection blocks the draft", async t => {
  const {calls,writer} = simulate(t,[plan,draft,reject,draft,reject]);
  await assert.rejects(writer.generate("task"), /rejected/);
  assert.equal(calls.length,5);
});

test("a malformed verifier response fails closed", async t => {
  const {writer} = simulate(t,[plan,draft,"not JSON"]);
  await assert.rejects(writer.generate("task"), /invalid JSON/);
});

test("exhaustion stops after distinct models are tried once", async t => {
  const {calls,writer} = simulate(t,[429,429]);
  await assert.rejects(writer.generate("task"), /No Gemini model/);
  assert.equal(calls.length,2);
});

test("permission errors do not trigger model fallback", async t => {
  const {calls,writer} = simulate(t,[403]);
  await assert.rejects(writer.generate("task"), /403/);
  assert.equal(calls.length,1);
});

test("sync requests a correction if search terms are absent from About", async t => {
  const first = {markdown:"# Demo\nUses React", description:"Example project"};
  const revised = {...first,description:"A React example project"};
  const {writer,calls} = simulate(t,[plan,JSON.stringify(first),approve,JSON.stringify(revised),approve]);
  assert.deepEqual(await writer.generate("task",{includeDescription:true,terms:["React"]}),revised);
  assert.match(calls[3].body,/term naturally in description/);
});

test("UTF-16 title recovery requires an exact repository match and never applies to source", async t => {
  const {getReadme,getFileContent}=await import("./src/github.js");
  const repo={owner:{login:"demo"},name:"Project",default_branch:"main"};
  let title="# Project\r\n";
  t.mock.method(globalThis,"fetch",async()=>Response.json({
    type:"file",encoding:"base64",path:"README.md",sha:"abc",
    content:Buffer.concat([Buffer.from("efbfbdefbfbd","hex"),Buffer.from(title,"utf16le")]).toString("base64")
  }));
  assert.equal((await getReadme(repo)).content,title);
  await assert.rejects(getFileContent(repo,"data"),/UTF-8/);
  title="# Different";
  await assert.rejects(getReadme(repo),/UTF-8/);
});

test("managed drafts get one correction for a repeated title",async t=>{
  const {writer,calls}=simulate(t,[plan,draft,approve,"## Usage\nTry this.",approve]);
  assert.equal(await writer.generate("task",{supplemental:true}),"## Usage\nTry this.");
  assert.match(calls[3].body,/section heading/);
});
