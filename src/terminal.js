// Central palette for terminal UI only. The first code is the 16-color fallback.
const palette = {
  accent:  [36,  43, "57;199;177"],
  title:   [96,  80, "103;219;203"],
  agent:   [94, 111, "143;178;255"],
  success: [92,  78, "91;205;147"],
  warning: [93, 215, "248;181;96"],
  error:   [91, 210, "255;128;128"],
  muted:   [90, 246, "143;158;171"],
};
export const outcomes = {
  updated: "success", previewed: "accent", unchanged: "muted",
  partial: "warning", skipped: "warning", failed: "error",
};

export function createTheme(stream, env = process.env) {
  const enabled = stream.isTTY && env.TERM !== "dumb" && !env.NO_COLOR && env.FORCE_COLOR !== "0";
  const depth = enabled ? (stream.getColorDepth?.() ?? 4) : 0;

  function paint(tone, value, bold = false) {
    if (depth < 4) return String(value);
    const [basic, indexed, rgb] = palette[tone];
    const code = depth >= 24 ? "38;2;" + rgb : depth >= 8 ? "38;5;" + indexed : basic;
    return "\x1b[" + (bold ? "1;" : "") + code + "m" + value + "\x1b[0m";
  }
  function header(title) {
    return paint("title", "RepoDoc AI", true) + paint("muted", "  /  ") + paint("accent", title, true);
  }
  function row(tone, label, detail) {
    return "  " + paint(tone, label.padEnd(12), true) + "  " + detail;
  }
  function repository(index, count, name) {
    const n = String(index).padStart(String(count).length, "0");
    return "\n" + paint("accent", "[" + n + "/" + count + "]") + "  " + paint("title", name, true);
  }
  function summary(totals) {
    const labels = Object.entries(totals).map(([key, count]) => ({
      text: count + " " + key, tone: count ? outcomes[key] : "muted", bold: count > 0,
    }));
    const width = (stream.columns ?? 90) - 2;
    const columns = [6, 3, 2, 1].find(n =>
      labels.every((_, i) => i % n !== 0 ||
        labels.slice(i, i + n).map(label => label.text).join("  |  ").length <= width)) ?? 1;
    const items = labels.map(label => paint(label.tone, label.text, label.bold));
    const lines = ["\n" + header("Sync summary")];
    for (let i = 0; i < items.length; i += columns) {
      lines.push("  " + items.slice(i, i + columns).join(paint("muted", "  |  ")));
    }
    return lines.join("\n");
  }
  return { paint, header, row, repository, summary };
}

// Injected loggers receive plain text, even when a parent terminal supports color.
export const themeFor = log => createTheme(log === console.log ? process.stdout : {});
