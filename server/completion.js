// Ghost-text completion: File path context, smart single-line vs multi-line mode, aur duplicate suffix cleanup.
const fs = require("fs");

const MAX_PREFIX = 1100;
const MAX_SUFFIX = 300;
const MAX_LINES = 10;

function tail(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(s.length - max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}

function head(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const nl = cut.lastIndexOf("\n");
  return nl > max - 200 ? cut.slice(0, nl) : cut;
}

// Agar suggestion ka end cursor ke baad wale text (suffix) se overlap kare to duplicate hata dein
function stripSuffixOverlap(text, suffix) {
  const s = suffix.trimStart();
  if (!s) return text;
  const maxCheck = Math.min(text.length, s.length, 40);
  for (let len = maxCheck; len >= 1; len--) {
    if (text.endsWith(s.slice(0, len))) {
      return text.slice(0, text.length - len);
    }
  }
  return text;
}

function createCompletion({
  llamaPort = Number(process.env.ALPHA_LLAMA_PORT || 8012),
  stateFile = process.env.ALPHA_MODEL_STATE || "/tmp/alphacode-model.json",
  fetchImpl = (...a) => fetch(...a),
} = {}) {
  const base = `http://127.0.0.1:${llamaPort}`;
  let inflight = null;
  let avgMs = 0;
  let requests = 0;

  async function ping() {
    try {
      const r = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch (_) {
      return false;
    }
  }

  async function status() {
    if (process.env.ALPHA_MODEL === "off") return { state: "off", message: "ALPHA_MODEL=off" };
    if (await ping()) return { state: "ready", avgMs: Math.round(avgMs), requests };
    let st = {};
    try {
      st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch (_) {}
    return { state: st.state || "not-started", message: st.message || "", pct: st.pct };
  }

  async function complete({ prefix, suffix, path: filePath, lang, signal, maxTokens }) {
    const rawPrefix = String(prefix || "");
    const rawSuffix = String(suffix || "");

    // Copilot-style file path header taaki model language aur file ka maksad samjhe
    const header = filePath ? `// File: ${filePath}${lang ? ` (${lang})` : ""}\n` : "";
    const p = header + tail(rawPrefix, MAX_PREFIX);
    const s = head(rawSuffix, MAX_SUFFIX);

    // Smart Mode: Agar user line ke beech me type kar raha hai to fast single-line dein;
    // agar nayi line ya '{' / ':' ke baad hai to poora multi-line block dein.
    const lastLine = rawPrefix.split("\n").pop() || "";
    const trimmedLine = lastLine.trim();
    const isBlockStart =
      trimmedLine === "" ||
      /[{:(\[=>]$/.test(trimmedLine) ||
      trimmedLine.startsWith("//") ||
      trimmedLine.startsWith("#");

    const tokens = Number(maxTokens) || (isBlockStart ? 80 : 28);
    const stops = isBlockStart
      ? ["<|endoftext|>", "<|fim_pad|>", "<|file_sep|>"]
      : ["\n", "<|endoftext|>", "<|fim_pad|>", "<|file_sep|>"];

    if (inflight) inflight.abort();
    const ac = new AbortController();
    inflight = ac;
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener("abort", () => ac.abort(), { once: true });
    }

    const t0 = Date.now();
    try {
      let res;
      try {
        res = await fetchImpl(`${base}/infill`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input_prefix: p,
            input_suffix: s,
            prompt: "",
            n_predict: Math.max(8, Math.min(160, tokens)),
            temperature: 0.0,
            stream: false,
            cache_prompt: true,
            t_max_predict_ms: 5000,
            stop: stops,
          }),
          signal: ac.signal,
        });
      } catch (e) {
        if (ac.signal.aborted) return { text: "", cancelled: true };
        throw Object.assign(new Error("model server tak nahi pahunch paaya"), { status: 503, notReady: true });
      }

      let data = null;
      try {
        data = await res.json();
      } catch (e) {
        if (ac.signal.aborted) return { text: "", cancelled: true };
      }
      if (!res.ok) {
        const msg = (data && data.error && (data.error.message || data.error)) || `model error HTTP ${res.status}`;
        throw Object.assign(new Error(String(msg)), { status: res.status === 503 ? 503 : 502, notReady: res.status === 503 });
      }

      let text = String((data && data.content) || "").replace(/<\|[\w-]+\|>[\s\S]*$/, "").replace(/\s+$/, "");
      text = stripSuffixOverlap(text, rawSuffix);
      if (!text.trim()) text = "";
      text = text.split("\n").slice(0, MAX_LINES).join("\n");

      const ms = Date.now() - t0;
      avgMs = requests === 0 ? ms : avgMs * 0.8 + ms * 0.2;
      requests++;
      return { text, ms };
    } finally {
      if (inflight === ac) inflight = null;
    }
  }

  return { complete, status, ping };
}

module.exports = { createCompletion, tail, head };
