#!/usr/bin/env node
// Codespace me coding model ek baar download karke chalu karta hai (start.sh isse background me chalata hai).
//
//   llama.cpp (llama-server, CPU build)  +  Qwen2.5-Coder 1.5B (GGUF, FIM)
//
// Sab kuch ~/.cache/alphacode me jaata hai, to Codespace stop/start ke baad dobara download nahi hota.
// Status /tmp/alphacode-model.json me likhta hai (server.js ka GET /model wahi padhta hai).
//
// Env:
//   ALPHA_MODEL=off              model band
//   ALPHA_MODEL_REPO=owner/repo  Hugging Face GGUF repo (default: ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF)
//   ALPHA_MODEL_FILE=name.gguf   repo me file ka naam (na do to API se Q8_0 wali chun leta hai)
//   ALPHA_LLAMA_PORT=8012

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");

const REPO = process.env.ALPHA_MODEL_REPO || "ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF";
const PORT = Number(process.env.ALPHA_LLAMA_PORT || 8012);
const ROOT_DIR = path.join(process.env.HOME || os.homedir(), ".cache", "alphacode");
const BIN_DIR = path.join(ROOT_DIR, "llama");
const MODEL_DIR = path.join(ROOT_DIR, "models", REPO.replace(/[^\w.-]+/g, "__"));
const STATE = process.env.ALPHA_MODEL_STATE || "/tmp/alphacode-model.json";
const LOCK = process.env.ALPHA_MODEL_LOCK || "/tmp/alphacode-model.lock";
const LLAMA_LOG = process.env.ALPHA_LLAMA_LOG || "/tmp/alphacode-llama.log";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

function setState(state, message = "", pct) {
  try {
    fs.writeFileSync(STATE, JSON.stringify({ state, message, pct, at: Date.now() }));
  } catch (_) {}
  log(`[${state}] ${message}`);
}

async function isHealthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch (_) {
    return false;
  }
}

// Do setup ek saath na chalein (postCreate/postStart/postAttach teeno start.sh chalate hain)
function acquireLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return false; // koi aur setup chal raha hai
      } catch (_) {}
    }
  } catch (_) {}
  fs.writeFileSync(LOCK, String(process.pid));
  return true;
}

function releaseLock() {
  try {
    if (Number(fs.readFileSync(LOCK, "utf8")) === process.pid) fs.unlinkSync(LOCK);
  } catch (_) {}
}

// ---- HTTP helpers ----

async function githubJson(url) {
  const base = { "user-agent": "alphacode-runner", accept: "application/vnd.github+json" };
  const tries = process.env.GITHUB_TOKEN ? [{ ...base, authorization: `Bearer ${process.env.GITHUB_TOKEN}` }, base] : [base];
  let last = 0;
  for (const headers of tries) {
    const r = await fetch(url, { headers });
    if (r.ok) return r.json();
    last = r.status;
  }
  throw new Error(`GitHub API ${last}: ${url}`);
}

async function downloadTo(url, dest, label) {
  const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "alphacode-runner" } });
  if (!res.ok || !res.body) throw new Error(`${label}: download fail (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  let got = 0;
  let lastPct = -1;
  const src = Readable.fromWeb(res.body);
  src.on("data", (c) => {
    got += c.length;
    if (!total) return;
    const pct = Math.floor((got * 100) / total);
    if (pct !== lastPct && pct % 5 === 0) {
      lastPct = pct;
      setState("downloading", `${label} ${pct}%`, pct);
    }
  });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await pipeline(src, fs.createWriteStream(dest + ".part"));
  fs.renameSync(dest + ".part", dest);
}

// ---- llama.cpp binary ----

function pickAsset(assets) {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const exact = new RegExp(`-bin-ubuntu-${arch}\\.(tar\\.gz|zip)$`);
  return (
    assets.find((a) => exact.test(a.name)) ||
    assets.find((a) => /ubuntu/.test(a.name) && a.name.includes(arch) && /\.(tar\.gz|zip)$/.test(a.name) && !/vulkan|rocm|cuda|openvino|sycl|hip|musa|cann/i.test(a.name))
  );
}

function findBin(dir, depth = 0) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name === "llama-server") return path.join(dir, e.name);
  }
  if (depth < 4) {
    for (const e of entries) {
      if (e.isDirectory()) {
        const f = findBin(path.join(dir, e.name), depth + 1);
        if (f) return f;
      }
    }
  }
  return null;
}

function extract(archive, dir) {
  let r;
  if (archive.endsWith(".zip")) {
    r = spawnSync("unzip", ["-o", "-q", archive, "-d", dir]);
    if (r.error) r = spawnSync("python3", ["-c", "import zipfile,sys;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", archive, dir]);
  } else {
    r = spawnSync("tar", ["-xzf", archive, "-C", dir]);
  }
  if (r.error || r.status !== 0) throw new Error(`archive khul nahi: ${r.error ? r.error.message : (r.stderr || "").toString().slice(0, 300)}`);
}

async function installBinary() {
  setState("downloading", "llama.cpp ka latest build dhoondh raha hoon");
  // /releases/latest kaam nahi karta: asli builds "prerelease" hote hain aur latest me sirf ek stub file hoti hai.
  const rels = await githubJson("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=6");
  let rel = null;
  let asset = null;
  for (const r of Array.isArray(rels) ? rels : []) {
    asset = pickAsset(r.assets || []);
    if (asset) {
      rel = r;
      break;
    }
  }
  if (!asset) {
    const first = (Array.isArray(rels) && rels[0]) || {};
    const names = (first.assets || []).map((a) => a.name).filter((n) => /ubuntu|linux/i.test(n)).slice(0, 6).join(", ");
    throw new Error(`llama.cpp: ${Array.isArray(rels) ? rels.length : 0} release dekhe, Linux CPU build nahi mila (${first.tag_name || "?"}: ${names || "koi linux asset nahi"})`);
  }
  log(`llama.cpp ${rel.tag_name}: ${asset.name}`);
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const archive = path.join(BIN_DIR, asset.name);
  await downloadTo(asset.browser_download_url, archive, "llama.cpp");
  setState("downloading", "llama.cpp khol raha hoon");
  extract(archive, BIN_DIR);
  try {
    fs.unlinkSync(archive);
  } catch (_) {}
  const bin = findBin(BIN_DIR);
  if (!bin) throw new Error("archive me llama-server nahi mila");
  fs.chmodSync(bin, 0o755);
  return bin;
}

// Binary ko libgomp jaisi library chahiye ho sakti hai; na mile to apt se lagane ki koshish.
function ensureLibs(bin) {
  const env = { ...process.env, LD_LIBRARY_PATH: [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") };
  const missing = () => ((spawnSync("ldd", [bin], { env, encoding: "utf8" }).stdout || "").split("\n").filter((l) => /not found/.test(l)));
  let m = missing();
  if (m.length) {
    log("library kam hai:", m.join(" | "), "-> libgomp1 laga raha hoon");
    spawnSync("sudo", ["-n", "apt-get", "update", "-qq"], { stdio: "ignore" });
    spawnSync("sudo", ["-n", "apt-get", "install", "-y", "libgomp1"], { stdio: "ignore" });
    m = missing();
    if (m.length) throw new Error(`library nahi mili: ${m.join(" | ").trim()}`);
  }
  return env;
}

// ---- model file ----

async function resolveModelFile() {
  if (process.env.ALPHA_MODEL_FILE) return process.env.ALPHA_MODEL_FILE;
  const r = await fetch(`https://huggingface.co/api/models/${REPO}`, { headers: { "user-agent": "alphacode-runner" } });
  if (!r.ok) throw new Error(`Hugging Face API ${r.status}: ${REPO}`);
  const info = await r.json();
  const files = (info.siblings || []).map((s) => s.rfilename).filter((f) => /\.gguf$/i.test(f) && !/mmproj|imatrix/i.test(f));
  if (!files.length) throw new Error(`${REPO} me .gguf file nahi mili`);
  return files.find((f) => /q8_0/i.test(f)) || files[0];
}

function localModel() {
  try {
    const f = fs.readdirSync(MODEL_DIR).find((n) => /\.gguf$/i.test(n));
    return f ? path.join(MODEL_DIR, f) : null;
  } catch (_) {
    return null;
  }
}

async function installModel() {
  const file = await resolveModelFile();
  const dest = path.join(MODEL_DIR, path.basename(file));
  await downloadTo(`https://huggingface.co/${REPO}/resolve/main/${file.split("/").map(encodeURIComponent).join("/")}`, dest, "model");
  return dest;
}

// ---- start ----

async function startLlama(bin, model, env) {
  const threads = Math.max(1, os.cpus().length);
  const out = fs.openSync(LLAMA_LOG, "a");
  fs.writeSync(out, `\n=== llama-server start ${new Date().toISOString()} threads=${threads} model=${path.basename(model)} ===\n`);
  const args = ["-m", model, "--host", "127.0.0.1", "--port", String(PORT), "-c", "2048", "-t", String(threads), "-np", "1"];
  const child = spawn(bin, args, { detached: true, stdio: ["ignore", out, out], env });
  let exited = false;
  child.on("exit", (code) => {
    exited = code;
  });
  child.unref();

  setState("starting", "model memory me load ho raha hai");
  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    if (await isHealthy()) return;
    if (exited !== false) throw new Error(`llama-server band ho gaya (code ${exited}); log: ${LLAMA_LOG}`);
  }
  throw new Error(`llama-server 3 minute me ready nahi hua; log: ${LLAMA_LOG}`);
}

async function main() {
  if (process.env.ALPHA_MODEL === "off") return setState("off", "ALPHA_MODEL=off");
  if (await isHealthy()) return log("model server pehle se chal raha hai");
  if (!acquireLock()) return log("doosra setup chal raha hai, main nikal raha hoon");

  try {
    let bin = findBin(BIN_DIR);
    if (!bin) bin = await installBinary();
    let model = localModel();
    if (!model) model = await installModel();
    const env = ensureLibs(bin);
    await startLlama(bin, model, env);
    setState("ready", path.basename(model));
  } catch (e) {
    setState("error", e && e.message ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    releaseLock();
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, pickAsset, findBin, resolveModelFile };
