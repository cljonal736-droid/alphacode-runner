// Shell sessions jo WebSocket tootne par bhi zinda rehte hain (tmux jaisa).
//
//   attach(sid, {cols, rows, off}, client)  -> handle { write, resize, kill, detach }
//   client = { send(text, total), close() }   // total = ab tak ka kul output (chars)

function createSessionStore({ spawnTerm, cap = 200000, detachMs = 12 * 60 * 60 * 1000 }) {
  const sessions = new Map();

  function destroy(sid) {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    clearTimeout(s.timer);
    try { s.term.kill(); } catch (_) {}
    try { s.client?.close(); } catch (_) {}
  }

  function create(sid, cols, rows) {
    const term = spawnTerm(cols, rows);
    const s = { term, buf: "", bufStart: 0, client: null, timer: null };
    term.onData((data) => {
      s.buf += data;
      if (s.buf.length > cap) {
        const cut = s.buf.length - cap;
        s.buf = s.buf.slice(cut);
        s.bufStart += cut;
      }
      s.client?.send(data, s.bufStart + s.buf.length);
    });
    term.onExit(() => {
      const client = s.client;
      sessions.delete(sid);
      clearTimeout(s.timer);
      try { client?.close(); } catch (_) {}
    });
    sessions.set(sid, s);
    return s;
  }

  function attach(sid, { cols = 80, rows = 24, off = 0 } = {}, client) {
    let s = sessions.get(sid);
    if (!s) {
      s = create(sid, cols, rows);
    } else {
      clearTimeout(s.timer);
      const prevClient = s.client;
      s.client = client;
      if (prevClient && prevClient !== client) {
        try { prevClient.close(); } catch (_) {}
      }
      try { s.term.resize(cols, rows); } catch (_) {}
    }
    s.client = client;

    // Jo output client ne abhi tak nahi dekha, wo bhejo (session reset hone par off > total handle karein).
    const total = s.bufStart + s.buf.length;
    const effectiveOff = off > total ? 0 : off;
    if (effectiveOff < total) {
      const from = Math.max(effectiveOff, s.bufStart) - s.bufStart;
      const replay = (effectiveOff < s.bufStart ? "\r\n[...purana output chhut gaya...]\r\n" : "") + s.buf.slice(from);
      if (replay) client.send(replay, total);
    }

    return {
      write: (d) => s.term.write(d),
      resize: (c, r) => { try { s.term.resize(c, r); } catch (_) {} },
      kill: () => destroy(sid),
      detach: () => {
        if (s.client !== client) return; // naya client pehle hi aa chuka hai
        s.client = null;
        clearTimeout(s.timer);
        s.timer = setTimeout(() => destroy(sid), detachMs);
        s.timer.unref?.();
      },
    };
  }

  return { attach, destroy, size: () => sessions.size };
}

module.exports = { createSessionStore };
