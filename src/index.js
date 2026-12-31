import { run } from "./cli.js";
import { redact } from "./analysis.js";
import { createTheme } from "./terminal.js";

run(process.argv.slice(2)).then(result => {
  if (result?.failed || result?.partial) process.exitCode = 1;
}).catch(error => {
  console.error(createTheme(process.stderr).row("error", "Error", redact(error.message)));
  process.exitCode = 1;
});

