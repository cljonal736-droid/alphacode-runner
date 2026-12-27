// Ghost-text completion: Codespace ke andar chalte llama-server (Qwen2.5-Coder, FIM) ko /infill bhejta hai.
//
//   const c = createCompletion();
//   await c.complete({ prefix, suffix, signal })  -> { text, ms }
//   await c.status()                              -> { state: "ready" | "downloading" | ... }
//
// Ek waqt me sirf ek request chalti hai: nayi aate hi purani cancel (CPU model par purani
// request ka jawab kisi kaam ka nahi hota).

const fs = require("fs");

const MAX_PREFIX = 1200; // chars (~400 tokens): 2 CPU cores par zyada context bahut dheema padta hai
const MAX_SUFFIX = 500;
const MAX_LINES = 6;

// prefix ka aakhri hissa, line ki shuruaat se (adhoori pehli line hata dete hain)
function tail(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(s.length - max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}

// suffix ka shuruaati hissa, poori line par khatam
function head(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const nl = cut.lastIndexOf("\n");
  return nl > max - 200 ? cut.slice(0, nl) : cut;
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

  async function complete({ prefix, suffix, signal, maxTokens = 32 }) {
    const p = tail(String(prefix || ""), MAX_PREFIX);
    const s = head(String(suffix || ""), MAX_SUFFIX);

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
            n_predict: Math.max(8, Math.min(160, Number(maxTokens) || 32)),
            temperature: 0.2,
            top_k: 40,
            top_p: 0.95,
            stream: false,
            stop: ["\n\n"], // blank line par ruk jao: aage ka faltu code generate nahi hota
            cache_prompt: true, // pichli request ka common prefix dobara process nahi hota
            t_max_predict_ms: 2500,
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

      // kabhi kabhi model ke special tokens (<|fim_pad|>, <|endoftext|> ...) text me aa jaate hain: wahin kaat do
      let text = String((data && data.content) || "").replace(/<\|[\w-]+\|>[\s\S]*$/, "").replace(/\s+$/, "");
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
