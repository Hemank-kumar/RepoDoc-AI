import { GoogleGenAI } from "@google/genai";
import { themeFor } from "./terminal.js";

const list = value => (value ?? "").split(",").map(item => item.trim()).filter(Boolean);

export function settings(env) {
  const keys = [...new Set([...list(env.GEMINI_API_KEY), ...list(env.GEMINI_API_KEYS)])];
  if (!keys.length) throw new Error("Set GEMINI_API_KEY or GEMINI_API_KEYS in .env");
  const configured = list(env.GEMINI_MODELS);
  const models = [...new Set(configured.length ? configured : [
    env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
  ])];
  if (models.some(model => !/^gemini-[a-z0-9.-]+$/i.test(model))) {
    throw new Error("Use comma-separated Gemini model IDs in GEMINI_MODELS");
  }
  return { keys, models };
}

// One pool per CLI run. Keep exhausted models out of subsequent agent calls.
export function createPool(env, log = console.log) {
  const ui = themeFor(log);
  const { keys, models } = settings(env);
  const clients = keys.map(apiKey => new GoogleGenAI({
    apiKey, vertexai: false,
    httpOptions: { retryOptions: { attempts: 1 }, timeout: 60_000 },
  }));
  let cursor = 0;
  return async function request(role, contents, config) {
    while (models.length) {
      const model = models[0];
      const client = clients[cursor++ % clients.length];
      log(ui.row("agent", role, model));
      let result;
      try {
        result = await client.models.generateContent({ model, contents, config });
      } catch (error) {
        const status = Number(error.status);
        if (![429, 503, 404].includes(status)) {
          const failure = new Error(role + " request failed (" + (status || "network error") + "). Check Gemini access.");
          failure.fatal = [401, 403].includes(status) || !status;
          throw failure;
        }
        models.shift();
        const next = models.length ? "Switching to " + models[0] : "No fallback left.";
        log(ui.row("warning", "Fallback", model + " unavailable (" + status + "). " + next));
        continue;
      }
      if (!result.text?.trim() || result.candidates?.[0]?.finishReason !== "STOP") {
        throw new Error(role + " returned incomplete output");
      }
      return result.text.trim();
    }
    const exhausted = new Error("No Gemini model available. Check model access or retry after quota resets.");
    exhausted.fatal = true;
    throw exhausted;
  };
}

