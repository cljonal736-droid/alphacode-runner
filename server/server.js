// Alphacode runner server — Codespace ke andar chalta hai.
//   WS   /pty?cols=80&rows=24   -> asli shell (PTY)
//   HTTP /fs/*                  -> files (list/read/write/mkdir/remove/rename)
//   GET  /health
//   GET  /model                 -> coding model ki halat (ready / downloading / ...)
//   POST /complete {prefix,suffix} -> ghost-text completion {text, ms}
//
// Protocol (WS):
//   client -> server : JSON  {"t":"i","d":"<keys>"}  |  {"t":"r","c":cols,"r":rows}
//   server -> client : plain text frames (shell output)
//
// Auth: GitHub gateway private port ko pehle hi protect karta hai. Upar se
// agar ALPHA_SECRET env set ho to header "x-alpha-secret" (ya ?s=) bhi
// match hona chahiye.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { createSessionStore } = require("./sessions");
const { createCompletion } = require("./completion");

// Koi anjaana error aaye to server girna nahi chahiye: log likho aur chalte raho.
process.on("uncaughtException", (e) => console.error(new Date().toISOString(), "uncaughtException:", e && e.stack ? e.stack : e));
process.on("unhandledRejection", (e) => console.error(new Date().toISOString(), "unhandledRejection:", e && e.stack ? e.stack : e));

const PORT = Number(process.env.ALPHA_PORT || 7681);
const ROOT = path.resolve(process.env.ALPHA_ROOT || "/workspaces");
const SECRET = process.env.ALPHA_SECRET || "";
const MAX_BODY = 50 * 1024 * 1024;

let pty = null;
try {
  pty = require("node-pty");
} catch (e) {
  console.error("node-pty load nahi hua:", e.message);
}

function authorized(req, url) {
  if (!SECRET) return true;
  const got = req.headers["x-alpha-secret"] || url.searchParams.get("s") || "";
  return got === SECRET;
}

// Path hamesha ROOT ke andar rahe
function safePath(p) {
  const full = path.resolve(ROOT, "." + path.sep + String(p || ""));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) {
    throw Object.assign(new Error("path ROOT se bahar hai"), { status: 400 });
  }
  return full;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body bahut bada"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(Object.assign(new Error("JSON galat hai"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

async function handleFs(req, res, url) {
  const op = url.pathname.replace(/^\/fs\//, "");
  const q = url.searchParams;

  if (op === "list" && req.method === "GET") {
    const dir = safePath(q.get("path") || "");
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const items = [];
    for (const e of entries) {
      let size, modifiedAt;
      try {
        const st = await fs.promises.stat(path.join(dir, e.name));
        size = st.size;
        modifiedAt = st.mtimeMs;
      } catch (_) {}
      items.push({ name: e.name, isDirectory: e.isDirectory(), size, modifiedAt });
    }
    return send(res, 200, { items });
  }

  if (op === "read" && req.method === "GET") {
    const file = safePath(q.get("path"));
    const buf = await fs.promises.readFile(file);
    return send(res, 200, { base64: buf.toString("base64") });
  }

  if (op === "write" && req.method === "PUT") {
    const b = await readBody(req);
    const file = safePath(b.path);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, Buffer.from(String(b.base64 || ""), "base64"));
    return send(res, 200, { ok: true });
  }

  if (op === "mkdir" && req.method === "POST") {
    const b = await readBody(req);
    await fs.promises.mkdir(safePath(b.path), { recursive: true });
    return send(res, 200, { ok: true });
  }

  if (op === "remove" && req.method === "POST") {
    const b = await readBody(req);
    const target = safePath(b.path);
    if (target === ROOT) throw Object.assign(new Error("ROOT delete nahi hoga"), { status: 400 });
    await fs.promises.rm(target, { recursive: true, force: true });
    return send(res, 200, { ok: true });
  }

  if (op === "rename" && req.method === "POST") {
    const b = await readBody(req);
    await fs.promises.rename(safePath(b.from), safePath(b.to));
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: "route nahi mila" });
}

// Chalte (LISTEN) TCP ports: /proc/net/tcp aur tcp6 se. Runner ka apna port, ssh aur system ports chhod dete hain.
function listeningPorts() {
  const ports = new Set();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (_) {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== "0A") continue; // 0A = LISTEN
      const port = parseInt(cols[1].split(":")[1], 16);
      if (port > 1023 && port < 32768 && port !== PORT && port !== 2222) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

// Ghost-text: chhota coding model (llama-server, model-setup.js chalata hai)
const completion = createCompletion();

async function handleComplete(req, res) {
  const ac = new AbortController();
  // app ne request chhod di (ya nayi aa gayi) to model ka kaam bhi rok do
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });
  try {
    const b = await readBody(req);
    const out = await completion.complete({ prefix: b.prefix, suffix: b.suffix, maxTokens: b.maxTokens, signal: ac.signal });
    if (!res.writableEnded) send(res, 200, out);
  } catch (e) {
    if (res.writableEnded) return;
    if (e.notReady) return send(res, 503, { error: "model abhi ready nahi hai", ...(await completion.status()) });
    send(res, e.status || 500, { error: e.message });
  }
}
async function handleChat(req, res) {
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });
  try {
    const b = await readBody(req);
    const stream = b.stream !== false;
    const llamaPort = Number(process.env.ALPHA_LLAMA_PORT || 8012);

    const llamaRes = await fetch(`http://127.0.0.1:${llamaPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: Array.isArray(b.messages) ? b.messages : [],
        max_tokens: Math.max(32, Math.min(1024, Number(b.maxTokens) || 512)),
        temperature: typeof b.temperature === "number" ? b.temperature : 0.3,
        stream,
      }),
      signal: ac.signal,
    });

    if (!llamaRes.ok) {
      return send(res, 503, { error: "model abhi ready nahi hai", ...(await completion.status()) });
    }

    if (!stream) {
      return send(res, 200, await llamaRes.json());
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    require("stream").Readable.fromWeb(llamaRes.body).pipe(res);
  } catch (e) {
    if (ac.signal.aborted || res.writableEnded) return;
    send(res, e.status || 502, { error: e.message });
  }
}


const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health") return send(res, 200, { ok: true, pty: !!pty, fallbackShell: !pty, root: ROOT });
  if (!authorized(req, url)) return send(res, 401, { error: "unauthorized" });
  if (url.pathname === "/ports") return send(res, 200, { ports: listeningPorts() });
  if (url.pathname === "/model" && req.method === "GET") return send(res, 200, await completion.status());
  if (url.pathname === "/complete" && req.method === "POST") return handleComplete(req, res);
  if (url.pathname === "/chat" && req.method === "POST") return handleChat(req, res);
  if (url.pathname.startsWith("/fs/")) {
    try {
      await handleFs(req, res, url);
    } catch (e) {
      send(res, e.status || (e.code === "ENOENT" ? 404 : 500), { error: e.message, code: e.code });
    }
    return;
  }
  send(res, 404, { error: "route nahi mila" });
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/pty" || !authorized(req, url)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => startPty(ws, url));
});

// node-pty na ho to util-linux ka `script` asli PTY deta hai (resize ke bina).
function fallbackTerm(shell, cwd, env, cols, rows) {
  const { spawn } = require("child_process");
  const child = spawn("script", ["-qfc", shell, "/dev/null"], {
    cwd,
    env: { ...env, COLUMNS: String(cols), LINES: String(rows) },
  });
  const listeners = [];
  child.stdout.on("data", (d) => listeners.forEach((f) => f(d.toString("utf8"))));
  child.stderr.on("data", (d) => listeners.forEach((f) => f(d.toString("utf8"))));
  return {
    onData: (f) => listeners.push(f),
    onExit: (f) => child.on("exit", f),
    write: (d) => child.stdin.write(d),
    resize: () => {},
    kill: () => child.kill(),
  };
}

function spawnTerm(cols, rows) {
  const cwd = fs.existsSync(ROOT) ? ROOT : process.env.HOME || "/";
  const shell = process.env.SHELL || "bash";
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
  return pty
    ? pty.spawn(shell, [], { name: "xterm-256color", cols, rows, cwd, env })
    : fallbackTerm(shell, cwd, env, cols, rows);
}

// v2 app: shell connection tootne par bhi zinda rehta hai (sid se dobara judta hai).
const store = createSessionStore({ spawnTerm });

function startPty(ws, url) {
  const cols = Number(url.searchParams.get("cols")) || 80;
  const rows = Number(url.searchParams.get("rows")) || 24;
  const v2 = url.searchParams.get("v") === "2";
  const sid = v2 ? url.searchParams.get("sid") || `s-${Date.now()}-${Math.random().toString(36).slice(2)}` : `legacy-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const off = Number(url.searchParams.get("off")) || 0;

  // v2: JSON frame {o: output, n: kul-output}. Purana app: seedha text.
  const client = {
    send: (text, total) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(v2 ? JSON.stringify({ o: text, n: total }) : text);
    },
    close: () => {
      try { ws.close(); } catch (_) {}
    },
  };

  let handle;
  try {
    handle = store.attach(sid, { cols, rows, off }, client);
  } catch (e) {
    ws.send(v2 ? JSON.stringify({ o: `\r\n[server] shell nahi khula: ${e.message}\r\n`, n: 0 }) : `\r\n[server] shell nahi khula: ${e.message}\r\n`);
    ws.close();
    return;
  }

  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (_) { return; }
    if (m.t === "i" && typeof m.d === "string") handle.write(m.d);
    else if (m.t === "r" && m.c > 0 && m.r > 0) handle.resize(Math.floor(m.c), Math.floor(m.r));
    else if (m.t === "x") handle.kill(); // app ne khud band kiya: shell bhi band
    // m.t === "p": heartbeat, kuch nahi karna
  });

  const gone = () => (v2 ? handle.detach() : handle.kill());
  ws.on("close", gone);
  ws.on("error", gone);
}

// Gateway/network ke beech me chupchap mare hue connections pakadne ke liye ping.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 25000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Alphacode server :${PORT} root=${ROOT} pty=${!!pty}`);
});
