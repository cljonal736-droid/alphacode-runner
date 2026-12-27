import { StateEffect, StateField, Prec } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { completionStatus } from "@codemirror/autocomplete";
import { send } from "./bridge.js";

export const setGhost = StateEffect.define();

class GhostWidget extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(o) { return o.text === this.text; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-ghost";
    s.style.whiteSpace = "pre";
    s.textContent = this.text;
    return s;
  }
  ignoreEvent() { return true; }
}

export const ghostField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setGhost)) return e.value;
    if (tr.docChanged || tr.selection) return null;
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => (v ? Decoration.set([Decoration.widget({ widget: new GhostWidget(v.text), side: 1 }).range(v.pos)]) : Decoration.none)),
});

export function acceptGhost(view) {
  const g = view.state.field(ghostField, false);
  if (!g) return false;
  view.dispatch({ changes: { from: g.pos, insert: g.text }, selection: { anchor: g.pos + g.text.length }, userEvent: "input.complete", scrollIntoView: true });
  send({ t: "ghost.visible", visible: false });
  return true;
}

export const ghostKeymap = Prec.highest(keymap.of([
  { key: "Tab", run: acceptGhost },
  { key: "Escape", run: (view) => { if (view.state.field(ghostField, false)) { view.dispatch({ effects: setGhost.of(null) }); send({ t: "ghost.visible", visible: false }); return true; } return false; } },
]));

export function createGhostTrigger({ getPath, getLang, isEnabled, getDelay }) {
  let timer = null, id = 0;
  const pending = new Map();
  const ext = EditorView.updateListener.of((u) => {
    if (!u.docChanged) return;
    clearTimeout(timer);
    if (u.state.field(ghostField, false) == null) send({ t: "ghost.visible", visible: false });
    if (!isEnabled()) return;
    const typed = u.transactions.some((t) => t.isUserEvent("input.type") || t.isUserEvent("delete") || t.isUserEvent("input.paste"));
    if (!typed) return;
    timer = setTimeout(() => {
      const view = u.view;
      const st = view.state;
      if (completionStatus(st) === "active") return;
      const head = st.selection.main.head;
      if (!st.selection.main.empty) return;
      const line = st.doc.lineAt(head);
      if (st.sliceDoc(head, line.to).trim() !== "") return;
      const prefix = st.sliceDoc(Math.max(0, head - 1200), head);
      if (prefix.trim().length < 3) return;
      const suffix = st.sliceDoc(head, Math.min(st.doc.length, head + 400));
      const my = ++id;
      pending.set(my, { head, len: st.doc.length });
      send({ t: "ai.ghost", id: my, path: getPath(), lang: getLang(), prefix, suffix });
    }, (getDelay && getDelay()) || 350);
  });
  const onResult = (view, msg) => {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (!p || msg.id !== id) return;
    const st = view.state;
    if (st.selection.main.head !== p.head || st.doc.length !== p.len || !msg.text) return;
    view.dispatch({ effects: setGhost.of({ pos: p.head, text: msg.text.replace(/\s+$/, "") }) });
    send({ t: "ghost.visible", visible: true });
  };
  return { extension: ext, onResult };
}
