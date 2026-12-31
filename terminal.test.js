import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters as plain } from "node:util";
import { createTheme } from "./src/terminal.js";
import { showProgress } from "./src/scan.js";

const totals = { updated: 6, previewed: 0, unchanged: 0, partial: 1, skipped: 1, failed: 8 };
const terminal = { isTTY: true, columns: 100, getColorDepth: () => 24 };

test("the terminal palette uses supported color depths and resets each label", () => {
  for (const [depth, code] of [[4,"36"],[8,"38;5;43"],[24,"38;2;57;199;177"]]) {
    const ui = createTheme({...terminal,getColorDepth:()=>depth}, {});
    assert.equal(ui.paint("accent","Sync"), "\x1b["+code+"mSync\x1b[0m");
    assert.equal(plain(ui.repository(2,15,"alice/demo")), "\n[02/15]  alice/demo");
    assert.equal(plain(ui.row("agent","Manager","model")).indexOf("model"), 16);
    for (const tone of ["success","warning","error","agent"]) {
      assert.ok(ui.row(tone,"Status","message").endsWith("\x1b[0m  message"));
    }
  }
});

test("piped output and disabled colors contain no styling", () => {
  for (const [stream,env] of [[{isTTY:false},{FORCE_COLOR:"1"}],[terminal,{NO_COLOR:"1"}],
      [terminal,{TERM:"dumb"}],[terminal,{FORCE_COLOR:"0"}]]) {
    const ui = createTheme(stream,env);
    const output = ui.header("Preview") + ui.summary(totals) + ui.row("warning","Review","example");
    assert.equal(output,plain(output));
  }
});

test("a narrow terminal keeps the summary legible and labeled", () => {
  const ui = createTheme({...terminal,columns:40},{});
  const summary = plain(ui.summary(totals));
  for (const line of summary.split("\n")) assert.ok(line.length<=40);
  for (const [key,count] of Object.entries(totals)) assert.ok(summary.includes(count+" "+key));
});

test("progress truncates visible text before applying color", () => {
  if (process.env.TERM === "dumb") return;
  let output="";
  showProgress("Checking README 1/15", {...terminal,columns:9,cursorTo(){},clearLine(){},write:v=>output=v});
  assert.equal(plain(output),"Checking");
});
