// Inbox: side panel of the PRs that need you, from status-git's shared("inbox") (no polling of its own).
// Sections (a PR appears once, first match wins): To fix, To review, Re-review, New comments, Ready to merge.
// Click a row: opens the git window straight on that PR (shared "git-open"); a row with a Rev draft ("drafted") opens the draft here read-only instead (g opens git). The header title opens the full Inbox.
// Section headers fold (state kept in localStorage). Keyboard: mod.json is focusable, so Alt+L (pane.go right) from the
// pane beside the panel focuses it; j/k or arrows move, Left/Right (h/l) fold and unfold, Enter opens or toggles,
// r refreshes, o opens the full Inbox; Alt+L steps to the next panel tab (Files), Alt+H to the previous or out of the panel (panel-keys), Esc leaves; a folds all.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { run, theme, shared, setShared, nextCommand, exec, hc, home, terminals, notify, focused } from "herdr";
import { leavePanel, dictate, clean, keyChip, keyHints } from "./lib.js";
import { SchedView, hcron } from "./sched-form.js";
import { PrView } from "./pr-view.js";
import { DevForm, bookmarks, removeBookmark, presetFor } from "./devs-form.js";
import { MARK, BM_KEY, short, PROBE, parse, tidy, sleep, dage, launch, kill } from "./devs.js";

const REV_HOST = "tm-serve";
// Approval detail (shown in place of the list). Everything an agent wrote is data: control and bidi characters are stripped and it is
// only ever drawn as plain text in an "untrusted" box, never interpreted or put on a command line.
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/, HASH_RE = /^[0-9a-f]{64}$/;
// Same split as the git window: the "## Proposed text" block is what would be posted; everything above it is rev's notes.
const proposedText = (md) => { const m = /^##\s+Proposed text[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im.exec(md || ""); return m ? m[1].trim().replace(/(?<!\n)\n(?!\n|\s*[-*] )/g, " ") : ""; };
const LS = "inbox-folded";
const loadFolded = () => { try { return new Set(JSON.parse(localStorage.getItem(LS) ?? "[]")); } catch { return new Set(); } };
const saveFolded = (s) => { try { localStorage.setItem(LS, JSON.stringify([...s])); } catch {} };

const DAY = 864e5;
const SHOW_READY = false; // approved PRs of mine: off while tm does not merge; turn on for repos where tm merges
const LABEL = { draft: "draft", cant: "can't review", fix: "to fix", review: "to review", rerev: "re-review", talk: "comments", wait: "waiting", ready: "ready", okd: "approved", overdue: "overdue", today: "today", running: "running", stopped: "stopped", on: "on", pending: "pending" };
const HCRON = async (args) => { const r = await exec("sh", ["-c", '"$HOME/.local/bin/hcron" "$@"', "hcron", ...args], { on: "tm-serve", timeout: 20000 }); if (r.code !== 0) throw new Error("hcron failed"); return JSON.parse(r.stdout); };
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const nextWhen = (ts) => { const d = new Date(ts * 1000), diff = (d - Date.now()) / 1000, p = (n) => String(n).padStart(2, "0"); return diff < 3600 ? `in ${Math.max(1, Math.round(diff / 60))}m` : diff < 86400 ? `in ${Math.floor(diff / 3600)}h` : `${DOW[d.getDay()]} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const GROUP = { tasks: "mine", appr: "repo", drafts: "repo", prs: "repo", okd: "repo", cant: "repo", wait: "repo" }; // a rule is drawn where the group changes
const PINNED = ["sched", "dev"]; // occasional sections: pinned under a divider at the bottom of the panel
const WAIT_DAYS = 3; // a waiting item older than this turns the group count amber
const AUTO_FOLD = ["dev", "sched", "wait", "cant", "okd"]; // occasional sections: folded on load only; the state is kept after that


const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const api = async (req) => { try { const r = await exec(home() + "/workspace/.tools/rcal", ["api", "--json", JSON.stringify(req)]); return JSON.parse(r.stdout); } catch { return { error: "rcal unavailable" }; } };
const isDone = (i) => i.status === "COMPLETED" || i.status === "CANCELLED";
const MAX_TASKS = 12;
const age = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s >= 86400 ? `${Math.floor(s / 86400)}d` : s >= 3600 ? `${Math.floor(s / 3600)}h` : `${Math.max(1, Math.floor(s / 60))}m`; };
// Review requests tm cannot act on. Two sources: tm (u key, shared "pr-skip", keyed "<repo>#<n>") and agents (marker file
// <date>-<repo>-<n>-cant-review.md in tm-serve rev/docs, first non-heading line = reason). A local entry with cleared:true wins
// over an agent marker (tm undid it). DRAFTS and AGENT_SKIPS are filled by the panel so sections() needs no extra arguments.
let DRAFTS = new Set(), AGENT_SKIPS = new Map();
// POSTED: "<repo>#<n>" -> head sha prefix from Rev's INDEX.md ("" if none) for reviews already posted. Such a PR is waiting on others, not to review, while its head is unchanged.
let POSTED = new Map();
const isPosted = (d) => { const h = POSTED.get(keyOf(d)); return h !== undefined && (!h || !d.head || d.head.startsWith(h)); };
const keyOf = (d) => `${d.repo.split("/")[1] ?? d.repo}#${d.n}`;
const skipOf = (d) => { const l = (shared("pr-skip") || {})[keyOf(d)]; if (l) return l.cleared ? null : l; const a = AGENT_SKIPS.get(keyOf(d)); return a ? { reason: a, by: "rev" } : null; };
const seenAt = (d) => (shared("pr-seen") || {})[d.url] || 0;

function sections(inb) {
  const take = new Set(), pick = (list, f) => list.filter((d) => !take.has(d.url) && f(d)).map((d) => (take.add(d.url), d));
  const real = (l) => (l ?? []).filter((d) => !d.draft);
  const mine = real(inb.mine), waiting = real(inb.waiting), review = real(inb.review);
  const fix = pick(mine, (d) => d.decision === "CHANGES_REQUESTED"); // only when a reviewer asked for changes
  const okd = pick(review, (d) => d.appr.length > 0 && !d.my && !isPosted(d)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)); // someone else already approved: not ours to review
  const donePosted = pick(review, (d) => !d.covered && !d.my && isPosted(d));
  const cant = pick(review, (d) => !d.covered && Boolean(skipOf(d)));
  const drafted = pick(review, (d) => !d.covered && !d.my && DRAFTS.has(keyOf(d))).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const toReview = pick(review, (d) => !d.covered).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const rerev = pick(waiting, (d) => Boolean(d.flag));
  const talk = pick(waiting, (d) => d.act > seenAt(d)); // comments on PRs tm reviewed; comments on tm's own PRs are waiting on others
  const ready = !SHOW_READY ? [] : pick(mine, (d) => d.ci !== "wait" && (d.appr.length > 0 || d.decision === "APPROVED"));
  const covered = review.filter((d) => d.covered && !take.has(d.url)).length;
  // Nothing for tm to do: own PRs with nothing to fix, PRs tm reviewed with no new commits, threads where tm spoke last
  // (act is 0 then). Approved own PRs that are ready to merge stay out: that is tm's move, not a wait.
  const wait = [...donePosted, ...pick(waiting, () => true), ...pick(mine, (d) => !(d.decision === "APPROVED" || (d.appr.length > 0 && d.ci !== "wait" && d.ci !== "fail")))].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  return { fix, okd, toReview, drafted, cant, rerev, talk, ready, wait, covered };
}

// dev-server and throwaway-mongo on tm-serve, from status-git's shared("broker") probe (plain status lines). Ids are
// validated here too: they end up in a command line.
const serveRows = (bk) => {
  const out = [];
  for (const l of bk?.dev ?? []) { const m = /^(\d{4,5}) (running|dead)(?:: (.*))?$/.exec(l); if (m) out.push({ type: "dev", id: m[1], up: m[2] === "running", text: m[3] ?? "" }); }
  for (const l of bk?.mongo ?? []) { const m = /^([A-Za-z0-9][A-Za-z0-9._-]*) (running|dead)(?: (.*))?$/.exec(l); if (m) out.push({ type: "mongo", id: m[1], up: m[2] === "running", text: m[3] ?? "" }); }
  return out;
};

export default class InboxPanel extends View {
  init(_props, cx) {
    this.cxRef = cx;
    this.inb = shared("inbox") || null; this.err = shared("inbox-error") || "";
    this.skipping = null; this.skipState = InputState.new({ placeholder: "Why can't you review it?  Enter saves, Esc cancels" }); this.skipState.on("submit", (_e, cx) => this.submitSkip(cx)); this.skipState.on("blur", (_e, cx) => { if (this.skipping) this.endSkip(cx, false); });
    this.drafts = new Set(); this.loadDrafts(cx); cx.timer.every(30000, (cx) => this.loadDrafts(cx));
    this.adding = false; this.cal = "tm"; this.addState = InputState.new({ placeholder: "New task…   @today  @tomorrow  @2026-11-20" });
    this.addState.on("submit", (_e, cx) => this.submitAdd(cx));
    this.addState.on("blur", (_e, cx) => { if (this.adding && !this.addState.value().trim()) { this.adding = false; cx.notify(); } });
    this.tasks = null; this.loadTasks(cx); cx.timer.every(60000, (cx) => this.loadTasks(cx));
    this.devs = null; this.devf = null; this.schedv = null; this.pv = null; this.armed = null; this.scanDevs(cx); cx.timer.every(8000, (cx) => this.scanDevs(cx));
    this.folded = loadFolded(); AUTO_FOLD.forEach((k) => this.folded.add(k)); this.devOpenAt = 0;
    this.jobs = null; this.loadJobs(cx); cx.timer.every(60000, (cx) => this.loadJobs(cx));
    this.dv = null; this.draftFiles = new Map(); this.det = null; this.marks = new Map(); this.confirm = false; this.running = false; this.results = null; this.pauseUntil = 0;
     /* dev servers start collapsed */ this.sel = null; this.handle = cx.focus_handle();
    cx.spawn(async (cx) => { for (;;) { const c = await nextCommand(); if (c === "devs") { this.folded.delete("dev"); saveFolded(this.folded); this.sel = "h:dev"; cx.notify(); this.handle.focus(); cx.timer.after(150, (cx) => { this.handle.focus(); cx.notify(); }); } else if (c === "focus") { this.handle.focus(); cx.timer.after(150, (cx) => { this.handle.focus(); cx.notify(); }); /* a panel that was just shown may not be in the focus tree yet: take it again */ if (!this.sel) this.sel = this.items()[0]?.id ?? null; cx.notify(); } } });
    if (!this.inb || Date.now() - this.inb.at > 45000) setShared("inbox-ask", Date.now());
    // No blur event exists: watch the handle, so the focus border follows the keyboard within 0.25 s.
    this.wasFocused = false;
    cx.timer.every(250, (cx) => { const f = this.handle.is_focused(); if (f !== this.wasFocused) { this.wasFocused = f; setShared("pf:inbox-tm", f); cx.notify(); } });
    cx.timer.every(3000, (cx) => {
      const b = shared("inbox"), er = shared("inbox-error") || "";
      if ((b && b.at !== this.inb?.at) || er !== this.err) { if (b) this.inb = b; this.err = er; }
      const ask = shared("inbox-open-dev") || 0; // the status-bar servers chip: unfold Dev servers
      if (ask > (this.devAsk ?? Date.now())) { this.folded.delete("dev"); this.devOpenAt = Date.now(); saveFolded(this.folded); }
      this.devAsk = Math.max(ask, this.devAsk ?? 0);
      if (this.det && !this.det.busy && !this.running && Date.now() - this.det.at > 15000) this.loadDetail(cx);
      this.publishParked();
      cx.notify(); // also keeps the relative ages and "new" marks current
    });
  }

  // Reviews Rev has drafted (tm-serve ~/workspace/rev/docs/<date>-<repo>-<n>-review.md) plus final texts on this machine
  // (docs/drafts/<repo>-pr-<n>.md): same sources as the git window's DRAFT mark. Keys are "<repo>#<n>".
  loadDrafts(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", 'ls "$HOME"/workspace/rev/docs/ 2>/dev/null'], { on: REV_HOST });
        if (r.code !== 0) return;
        const set = new Set(), files = new Map();
        // Rev's INDEX.md is the source for a draft's status: "<repo>#<n> | verdict | risk | file | <status>"; the last line per PR wins.
        // A PR whose status starts with "posted" is no longer a draft to check (a later review request on it is a normal request).
        const posted = new Map();
        try {
          const ix = await exec("sh", ["-c", 'cat "$HOME"/workspace/rev/docs/INDEX.md 2>/dev/null'], { on: REV_HOST });
          if (ix.code === 0) { const last = new Map(); for (const ln of ix.stdout.split("\n")) { const c = ln.split("|").map((x) => x.trim()); if (c.length >= 5 && /^[\w.-]+#\d+$/.test(c[0])) last.set(c[0], c[4]); } for (const [k, s] of last) if (/^posted\b/i.test(s)) posted.set(k, (/\(head ([0-9a-f]{7,40})\)/i.exec(s) ?? [])[1] ?? ""); }
        } catch {}
        for (const f of r.stdout.split("\n").map((x) => x.trim()).sort()) { const m = /^\d{4}-\d{2}-\d{2}-(.+)-(\d+)-review\.md$/.exec(f); if (m) { if (!posted.has(m[1] + "#" + m[2])) set.add(m[1] + "#" + m[2]); files.set(m[1] + "#" + m[2], f); } }
        const marks = r.stdout.split("\n").map((x) => x.trim()).filter((f) => /^[\w.-]+$/.test(f) && /^\d{4}-\d{2}-\d{2}-.+-\d+-cant-review\.md$/.test(f)), skips = new Map();
        if (marks.length) {
          const q = await exec("sh", ["-c", 'cd "$HOME"/workspace/rev/docs 2>/dev/null && for f in "$@"; do printf "@@%s\\n" "$f"; head -c 600 "$f"; echo; done', "sh", ...marks], { on: REV_HOST });
          if (q.code === 0) for (const blk of q.stdout.split(/^@@/m).slice(1)) {
            const [name, ...rest] = blk.split("\n"), m = /^\d{4}-\d{2}-\d{2}-(.+)-(\d+)-cant-review\.md$/.exec(name.trim());
            if (!m) continue;
            const lines = rest.map((x) => x.trim()).filter(Boolean), text = lines.find((l) => !l.startsWith("#")) ?? lines[0] ?? "";
            files.set("skip:" + m[1] + "#" + m[2], name.trim()); skips.set(m[1] + "#" + m[2], clean(text.replace(/^[#>*\-\s]+/, ""), 120) || "marked by rev");
          }
        }
        POSTED = posted; this.draftFiles = files;
        if ([...skips].join() !== [...AGENT_SKIPS].join()) { AGENT_SKIPS = skips; cx.notify(); }
        try {
          const l = await hc(["exec", "sh", "-c", 'find "$HOME/workspace" "$HOME/repos" -maxdepth 8 -path "*/docs/drafts/*-pr-*.md" 2>/dev/null']);
          if (l.code === 0) for (const f of l.stdout.split("\n")) { const m = /^(.+)-pr-(\d+)\.md$/.exec(f.trim().split("/").pop()); if (m) set.add(m[1] + "#" + m[2]); }
        } catch {}
        if ([...set].sort().join() !== [...this.drafts].sort().join()) { this.drafts = set; DRAFTS = set; cx.notify(); }
      } catch {}
    });
  }

  // u on a review row: an input row opens in the "Can't review" section; Enter saves the reason (blank is fine), Esc cancels.
  // u on a Can't review row undoes it (also for an agent marker: a local cleared entry wins, the file on tm-serve stays).
  startSkip(d, cx) {
    this.skipping = d; this.folded.delete("cant"); this.skipState.set_value(""); this.sel = "a:skip"; cx.notify();
    cx.timer.after(40, () => this.skipState.focus());
  }

  endSkip(cx, refocus = true) { const d = this.skipping; this.skipping = null; this.skipState.set_value(""); if (d && this.sel === "a:skip") this.sel = "r:" + d.url; if (refocus) this.handle.focus(); cx.notify(); }

  submitSkip(cx) {
    const d = this.skipping; if (!d) return;
    const m = { ...(shared("pr-skip") || {}) }; m[keyOf(d)] = { reason: clean(this.skipState.value().trim(), 80) || "can't review", by: "tm", at: Date.now() };
    setShared("pr-skip", m); this.publishParked(); this.endSkip(cx);
  }

  unskip(d, cx) { const m = { ...(shared("pr-skip") || {}) }; m[keyOf(d)] = { cleared: true, at: Date.now() }; setShared("pr-skip", m); this.publishParked(); cx.notify(); }

  // status-git counts, toasts and the header chip skip these PRs: it reads the list of urls from shared("pr-parked").
  publishParked() {
    const inb = this.inb; if (!inb) return;
    const urls = (inb.review ?? []).filter((d) => (d.appr.length > 0 && !d.my && !isPosted(d)) || !d.covered && (skipOf(d) || (!d.my && (DRAFTS.has(keyOf(d)) || isPosted(d))))).map((d) => d.url).sort();
    if (JSON.stringify(urls) !== JSON.stringify(shared("pr-parked") ?? [])) setShared("pr-parked", urls);
  }

  // Quick add: n (or +) opens a row at the top; Enter saves, Tab / the chip cycles TM, YNK, WRK, Esc cancels. A trailing
  // @today, @tomorrow or @YYYY-MM-DD sets the due date.
  startAdd(cx) {
    this.adding = true; this.folded.delete("tasks"); this.addState.set_value(""); cx.notify();
    cx.timer.after(40, () => this.addState.focus());
  }

  endAdd(cx) { this.adding = false; this.addState.set_value(""); this.handle.focus(); cx.notify(); }

  cycleCal(cx) { this.cal = { tm: "ynk", ynk: "wrk", wrk: "tm" }[this.cal]; cx.notify(); cx.timer.after(20, () => this.addState.focus()); }

  async submitAdd(cx) {
    let title = this.addState.value().trim(), due = "";
    const m = /\s@(\S+)$/.exec(" " + title);
    if (m) {
      const w = m[1].toLowerCase(), d = new Date();
      if (w === "today") due = ymd(d); else if (w === "tomorrow") { d.setDate(d.getDate() + 1); due = ymd(d); } else if (/^\d{4}-\d{2}-\d{2}$/.test(w)) due = w;
      if (due) title = title.slice(0, title.length - m[0].length + 1).trim();
    }
    if (!title) return this.endAdd(cx);
    const cal = this.cal;
    this.endAdd(cx);
    const r = await api({ op: "create", kind: "task", cal, title });
    if (!r.item) return notify({ title: "Task not added", body: r.error ?? "rcal failed", level: "error" });
    let item = r.item;
    if (due) { const u = await api({ op: "save", id: item.id, etag: item.etag, raw: item.raw, fields: { due } }); if (u.item) item = u.item; }
    // The cx of this async method may be dead after the awaits: show the task now, and reload through the long-lived one.
    this.tasks = [...(this.tasks ?? []), item].sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
    this.cxRef.notify();
    this.cxRef.timer.after(300, (c) => this.loadTasks(c));
  }

  // Open tasks from the Memo calendars (rcal), earliest due first, undated last.
  loadTasks(cx) {
    cx.spawn(async (cx) => {
      const l = await api({ op: "list" });
      if (l.error || !l.items) return;
      const t = l.items.filter((i) => i.kind === "task" && !isDone(i));
      t.sort((a, b) => ((a.due || "9999").localeCompare(b.due || "9999")) || ((a.prio || 10) - (b.prio || 10)));
      this.tasks = t; cx.notify();
    });
  }

  // Everything listening on this computer: bookmarked first, then project servers, then the rest.
  scanDevs(cx) {
    if (this.scanning) return; this.scanning = true;
    cx.spawn(async (cx) => {
      try { const r = await exec("sh", ["-c", PROBE]); const bms = Array.isArray(shared(BM_KEY)) ? shared(BM_KEY) : [], rank = (l) => (l.bm ? 0 : l.root ? 1 : 2);
        this.devs = parse(r.stdout).sort((a, b) => rank(a) - rank(b) || a.port - b.port); this.bms = bms; cx.notify(); } catch {}
      this.scanning = false;
    });
  }

  bmName(l) { const b = (Array.isArray(shared(BM_KEY)) ? shared(BM_KEY) : []).find((x) => x.id === l.bm); return b?.name || (l.root ? l.root.split("/").pop() : l.comm || short(l)); }

  // d deletes the task for good: needs a second press within 3 s.
  async remove(k, cx) {
    const mark = "del" + k.id;
    if (this.armed !== mark) { this.armed = mark; cx.notify(); cx.timer.after(3000, (cx) => { if (this.armed === mark) { this.armed = null; cx.notify(); } }); return; }
    this.armed = null;
    const items = this.items(), i = items.findIndex((x) => x.id === "t:" + k.id);
    this.tasks = this.tasks.filter((x) => x.id !== k.id);
    const next = this.items(); this.sel = next[Math.min(Math.max(i, 0), next.length - 1)]?.id ?? null; cx.notify();
    const r = await api({ op: "delete", id: k.id });
    if (r.error) { notify({ title: "Task not deleted", body: r.error, level: "error" }); this.cxRef.timer.after(0, (c) => this.loadTasks(c)); }
  }

  async complete(k, cx) {
    const items = this.items(), i = items.findIndex((x) => x.id === "t:" + k.id);
    this.tasks = this.tasks.filter((x) => x.id !== k.id);
    const next = this.items(); this.sel = next[Math.min(Math.max(i, 0), next.length - 1)]?.id ?? null; cx.notify();
    const r = await api({ op: "save", id: k.id, etag: k.etag, raw: k.raw, fields: { status: "COMPLETED" } });
    if (!r.item) this.loadTasks(cx);
  }

  terminalFor(id) { return terminals().find((t) => (t.state ?? "live") === "live" && (t.labels?.devservers === id || JSON.stringify(t.argv ?? []).includes(MARK + id))); }

  launch(folder, cmd, name, id) { return launch(folder, cmd, name, id); }

  kill(l) { return kill(l); }

  // Schedules: the editor (sched-form.js) replaces the list until Esc; toggle and run-now are keys on the row.
  openSched(job, cx) { this.folded.delete("sched"); saveFolded(this.folded); this.schedv = new SchedView(this); this.schedv.open(job, cx); }
  jobAct(args, cx, done) {
    if (this.jobBusy) return; this.jobBusy = true; cx.notify();
    cx.spawn(async (cx) => {
      try { await hcron(args); this.loadJobs(cx); done?.(); } catch (e) { notify({ title: "Schedules", body: String(e.message ?? e), level: "error" }); }
      this.jobBusy = false; cx.notify();
    });
  }
  toggleJob(j, cx) { this.jobAct([j.enabled ? "disable" : "enable", j.name], cx); }
  runJob(j, cx) { this.jobAct(["run", j.name], cx, () => { notify({ title: "Schedules", body: j.name + " started", level: "info" }); cx.timer.after(8000, (c) => this.loadJobs(c)); }); }

  // Bookmark form (devs-form.js): an inline box at the top of the Dev servers section. preset: name/cmd/folder; editId: a bookmark to replace.
  openForm(preset, editId, cx) { this.folded.delete("dev"); saveFolded(this.folded); this.devf = new DevForm(this); this.devf.open(preset, editId, cx); }
  // Live output of a bookmark's command (its hidden terminal) in a peek.
  output(b) { const t = b && this.terminalFor(b.id); if (t) run("terminal.peek", { terminal: t.address }); else notify({ title: (b?.name ?? "Server") + " has no output to show", body: "Only servers started with Start from a bookmark have a terminal.", level: "info" }); }
  // The bookmark behind a Dev servers row: a stopped bookmark row, or a running server that was started from one.
  bmOf(it) { const id = it?.kind === "bm" ? it.b.id : it?.kind === "dev" ? it.l.bm : null; return id ? bookmarks().find((x) => x.id === id) ?? null : null; }

  startBm(b, cx) {
    if (this.terminalFor(b.id)) return;
    cx.spawn(async (cx) => { await this.launch(b.folder, b.cmd, "dev-" + b.id, b.id); await sleep(800); this.scanDevs(cx); });
  }

  // Stop and restart need a second press (or click) within 3 s.
  act(l, what, cx) {
    const id = "d:" + l.pid + ":" + l.port, mark = what + id;
    if (this.armed !== mark) { this.armed = mark; cx.notify(); cx.timer.after(3000, (cx) => { if (this.armed === mark) { this.armed = null; cx.notify(); } }); return; }
    this.armed = null; cx.notify();
    cx.spawn(async (cx) => {
      const b = l.bm ? (this.bms ?? []).find((x) => x.id === l.bm) : null, t = b ? this.terminalFor(b.id) : null;
      if (t) await hc(["kill", t.address]).catch(() => {}); else await this.kill(l);
      if (what === "stop") { await sleep(500); return this.scanDevs(cx); }
      const folder = b?.folder || l.cwd || l.root, cmd = b?.cmd || l.cmd;
      if (!folder || !cmd) return notify({ title: "Can't restart", body: "No working folder or command for this process", level: "error" });
      for (let i = 0; i < 12; i++) { await sleep(300); const r = await exec("sh", ["-c", 'kill -0 "$1" 2>/dev/null && echo up', "sh", String(l.pid)]); if (!r.stdout.includes("up")) break; }
      await this.launch(folder, cmd, b ? "dev-" + b.id : "dev-" + Math.random().toString(36).slice(2, 8), b?.id ?? null);
      await sleep(800); this.scanDevs(cx);
    });
  }

  // tm-serve rows: stop needs a second press within 3 s; the tunnel is a visible tab that tm closes. Nothing here starts a server.
  stopServe(x, cx) {
    const mark = "srv" + x.type + x.id;
    if (this.armed !== mark) { this.armed = mark; cx.notify(); cx.timer.after(3000, (cx) => { if (this.armed === mark) { this.armed = null; cx.notify(); } }); return; }
    this.armed = null; cx.notify();
    if (!(x.type === "dev" ? /^\d{4,5}$/ : /^[A-Za-z0-9][A-Za-z0-9._-]*$/).test(x.id)) return;
    exec("sh", ["-c", '"$HOME/.local/bin/$1" stop "$2"', "sh", x.type === "dev" ? "dev-server" : "throwaway-mongo", x.id], { on: REV_HOST, timeout: 20000 })
      .then((r) => { if (r.code !== 0) notify({ title: "Not stopped", body: (r.stderr || r.stdout).trim().split("\n")[0], level: "error" }); setShared("broker-ask", Date.now()); })
      .catch((e) => notify({ title: "Not stopped", body: String(e.message ?? e), level: "error" }));
  }

  tunnel(x) {
    if (x.type !== "dev" || !x.up || !/^\d{4,5}$/.test(x.id) || Number(x.id) < 1024 || Number(x.id) > 65535) return notify({ title: "Tunnel is for a running dev server", level: "info" });
    run("terminal.open", { argv: ["ssh", "-N", "-L", `${x.id}:127.0.0.1:${x.id}`, REV_HOST], place: "tab", name: "tunnel-" + x.id });
    notify({ title: `Tunnel :${x.id} opened in a tab`, body: `Browse http://localhost:${x.id}. Close that tab to end it.`, level: "info" });
  }

  // A PR with a queued review or comment shows once, as its approval row (the action that is left); the PR row hides meanwhile.
  prKey(repo, n) { return `${String(repo ?? "").toLowerCase()}#${n}`; }
  queuedPrs() { const q = shared("broker")?.queue ?? []; return new Set(q.filter((x) => (x.kind === "review" || x.kind === "comment") && x.pr).map((x) => this.prKey(x.repo, x.pr))); }
  prFor(repo, n) { const i = this.inb; if (!i) return null; return [...(i.review ?? []), ...(i.waiting ?? []), ...(i.mine ?? [])].find((d) => this.prKey(d.repo, d.n) === this.prKey(repo, n)) ?? null; }

  // Flat list of what is on screen: one header per thing (so far: Pull requests), then its rows unless folded.
  items() {
    const out = [];
    const push = (key, name, n, counts, rows, force) => { if (!n && !force) return; out.push({ id: "h:" + key, head: true, key, name, n, counts }); if (!this.folded.has(key)) out.push(...rows); };
    const inb = this.inb, bk = shared("broker");
    // Broker requests waiting for tm on tm-serve (read only; tm answers in gb-ok) plus the broker health line.
    if (bk) push("appr", "Approvals", bk.queue.length, [["pending", bk.queue.length]].filter(([, c]) => c), [...bk.queue.map((q) => ({ id: "q:" + q.id, key: "appr", kind: "appr", q })), ], false);
    if (inb) {
      const s = sections(inb);
      const hide = this.queuedPrs(), vis = (l) => l.filter((d) => !hide.has(this.prKey(d.repo, d.n)));
      const cats = [["fix", vis(s.fix)], ["review", vis(s.toReview)], ["rerev", vis(s.rerev)], ["talk", vis(s.talk)], ["ready", vis(s.ready)]];
      const n = cats.reduce((a, [, l]) => a + l.length, 0);
      const dr = vis(s.drafted), cn = vis(s.cant), ok = vis(s.okd);
      push("drafts", "Drafts to check", dr.length, [["draft", dr.length]], dr.map((d) => ({ id: "r:" + d.url, key: "drafts", kind: "pr", cat: "draft", d })));
      push("cant", "Can't review", cn.length, [["cant", cn.length]], [...(this.skipping ? [{ id: "a:skip", key: "cant", kind: "skip" }] : []), ...cn.map((d) => ({ id: "r:" + d.url, key: "cant", kind: "pr", cat: "cant", d }))], Boolean(this.skipping));
      push("okd", "Approved by others", ok.length, [["okd", ok.length]], ok.map((d) => ({ id: "r:" + d.url, key: "okd", kind: "pr", cat: "okd", d })));
      push("prs", "Pull requests", n, cats.filter(([, l]) => l.length).map(([k, l]) => [k, l.length]), cats.flatMap(([cat, list]) => list.map((d) => ({ id: "r:" + d.url, key: "prs", kind: "pr", cat, d }))));
    }
    if (this.tasks?.length || this.adding) {
      this.tasks ??= [];
      const td = ymd(new Date()), late = this.tasks.filter((k) => k.due && k.due.slice(0, 10) < td).length, tod = this.tasks.filter((k) => k.due && k.due.slice(0, 10) === td).length;
      push("tasks", "Tasks", this.tasks.length, [["overdue", late], ["today", tod]].filter(([, c]) => c), [...(this.adding ? [{ id: "a:add", key: "tasks", kind: "add" }] : []), ...this.tasks.slice(0, MAX_TASKS).map((k) => ({ id: "t:" + k.id, key: "tasks", kind: "task", k }))], this.adding);
      if (this.tasks.length > MAX_TASKS && !this.folded.has("tasks")) out.push({ id: "m:tasks", key: "tasks", kind: "more", text: `+${this.tasks.length - MAX_TASKS} more in Memo` });
    }
    if (inb) {
      const hideW = this.queuedPrs(), w = sections(inb).wait.filter((d) => !hideW.has(this.prKey(d.repo, d.n)));
      push("wait", "Waiting on others", w.length, [["wait", w.length]], w.map((d) => ({ id: "w:" + d.url, key: "wait", kind: "pr", cat: "wait", d })));
    }
    if (this.jobs?.length) push("sched", "Schedules", this.jobs.length, [["on", this.jobs.filter((j) => j.enabled).length]].filter(([, c]) => c), this.jobs.map((j) => ({ id: "j:" + j.name, key: "sched", kind: "job", j })));
    if (this.devs) {
      const bms = (Array.isArray(shared(BM_KEY)) ? shared(BM_KEY) : []).filter((b) => !this.devs.some((l) => l.bm === b.id));
      const srv = serveRows(bk), up = this.devs.length + srv.filter((x) => x.up).length;
      push("dev", "Dev servers", this.devs.length + bms.length + srv.length, [["running", up], ["stopped", bms.length + srv.filter((x) => !x.up).length]].filter(([, c]) => c),
        [...(this.devf ? [{ id: "f:dev", key: "dev", kind: "devform" }] : []), ...bms.map((b) => ({ id: "b:" + b.id, key: "dev", kind: "bm", b })), ...this.devs.map((l) => ({ id: "d:" + l.pid + ":" + l.port, key: "dev", kind: "dev", l })), ...srv.map((x) => ({ id: "v:" + x.type + x.id, key: "dev", kind: "srv", x }))], Boolean(this.devf));
    }
    // Order: mine (Tasks) first, then repo work (Approvals, Pull requests, Waiting), then the pinned occasional sections. Stable sort keeps row order.
    const rank = { tasks: 0, appr: 1, drafts: 2, prs: 3, okd: 3.5, cant: 4, wait: 5, sched: 6, dev: 7 };
    out.sort((a, b) => (rank[a.key] ?? 9) - (rank[b.key] ?? 9));
    return out;
  }

  foldAll(cx) {
    const heads = this.items().filter((x) => x.head).map((x) => x.key), all = heads.every((k) => this.folded.has(k));
    for (const k of heads) all ? this.folded.delete(k) : this.folded.add(k);
    this.sel = heads[0] ? "h:" + heads[0] : null; saveFolded(this.folded); cx.notify();
  }

  // Dev servers and Schedules are for an occasional look: fold them again when the panel loses focus (or 60 s after a mouse open).
  collapseAuto() {
    for (const k of AUTO_FOLD) this.folded.add(k);
    saveFolded(this.folded);
    if (/^(d|j):/.test(this.sel ?? "")) this.sel = this.sel.startsWith("d:") ? "h:dev" : "h:sched";
  }

  loadJobs(cx) {
    cx.spawn(async (cx) => { try { this.jobs = await HCRON(["list"]); cx.notify(); } catch {} });
  }

  fold(key, cx) {
    if (this.folded.has(key)) this.folded.delete(key); else this.folded.add(key);
    if (AUTO_FOLD.includes(key)) this.devOpenAt = Date.now();
    saveFolded(this.folded); cx.notify();
  }

  key(e, cx) {
    const k = e.key, items = this.det ? [] : this.items();
    if (this.dv) return this.dvKey(e, cx);
    if (this.pv) return this.pv.key(e, cx);
    if (this.schedv) return this.schedv.key(e, cx);
    if (this.devf) return this.devf.key(e, cx);
    if (this.det) return this.detKey(e, cx);
    if (this.adding && dictate(e, cx, this.addState)) return;
    if (this.skipping && dictate(e, cx, this.skipState)) return;
    if (this.skipping) { if (k === "escape") this.endSkip(cx); else return; cx.stop_propagation(); return; }
    if (this.adding) { if (k === "escape") this.endAdd(cx); else if (k === "tab") this.cycleCal(cx); else return; cx.stop_propagation(); return; }
    if (e.modifiers?.alt && ["h", "j", "k", "l"].includes(k)) { leavePanel({ h: "left", j: "down", k: "up", l: "right" }[k]); cx.timer.after(150, (cx) => cx.notify()); cx.stop_propagation(); return; }
    if (k === "escape") { leavePanel("left"); cx.timer.after(150, (cx) => cx.notify()); cx.stop_propagation(); return; }
    if (k === "n") { const nk = items.find((x) => x.id === this.sel)?.key; if (nk === "dev") this.openForm(null, null, cx); else if (nk === "sched") this.openSched(null, cx); else this.startAdd(cx); cx.stop_propagation(); return; }
    let i = items.findIndex((x) => x.id === this.sel); if (i < 0) i = 0;
    const cur = items[i];
    if (k === "down" || k === "j") this.sel = items[(i + 1) % items.length]?.id ?? null; // wraps: last row -> first
    else if (k === "up" || k === "k") this.sel = items[(i - 1 + items.length) % items.length]?.id ?? null; // first row -> last (e.g. Dev servers)
    else if (k === "G" || (k === "g" && e.modifiers?.shift)) this.sel = items[items.length - 1]?.id ?? null;
    else if (k === "g") this.sel = items[0]?.id ?? null;
    else if ((k === "left" || k === "h") && cur) {
      if (cur.head) { if (!this.folded.has(cur.key)) this.fold(cur.key, cx); }
      else this.sel = "h:" + cur.key; // from a row: up to its header
    } else if ((k === "right" || k === "l") && cur?.head) { if (this.folded.has(cur.key)) this.fold(cur.key, cx); }
    else if (k === "space" && cur?.kind === "job") { this.toggleJob(cur.j, cx); }
    else if (k === "r" && cur?.kind === "job") { this.runJob(cur.j, cx); }
    else if ((k === "enter" || k === "space") && cur) { if (cur.head) this.fold(cur.key, cx); else this.activate(cur); }
    else if (k === "u" && cur?.kind === "pr" && (cur.cat === "review" || cur.cat === "draft")) { this.startSkip(cur.d, cx); return cx.stop_propagation(); }
    else if (k === "u" && cur?.kind === "pr" && cur.cat === "cant") { this.unskip(cur.d, cx); return cx.stop_propagation(); }
    else if (k === "d" && cur?.kind === "task") { this.remove(cur.k, cx); return cx.stop_propagation(); }
    else if (k === "x" && cur?.kind === "task") { this.complete(cur.k, cx); return cx.stop_propagation(); }
    else if ((k === "s" || k === "r") && cur?.kind === "bm") { this.startBm(cur.b, cx); }
    else if ((k === "s" || k === "r") && cur?.kind === "dev") { this.act(cur.l, k === "s" ? "stop" : "restart", cx); }
    else if (k === "s" && cur?.kind === "srv") { this.stopServe(cur.x, cx); }
    else if (k === "t" && cur?.kind === "srv") { this.tunnel(cur.x); }
    else if (k === "e" && this.bmOf(cur)) { const b = this.bmOf(cur); this.openForm(b, b.id, cx); }
    else if (k === "b" && cur?.kind === "dev" && !cur.l.bm) { this.openForm(presetFor(cur.l), null, cx); }
    else if (k === "d" && cur?.kind === "bm") { removeBookmark(cur.b); this.sel = "h:dev"; this.scanDevs(cx); }
    else if (k === "o" && this.bmOf(cur)) { this.output(this.bmOf(cur)); }
    else if (k === "a") this.foldAll(cx);
    else if (k === "r") { setShared("inbox-ask", Date.now()); setShared("broker-ask", Date.now()); }
    else if (k === "o" && cur?.kind === "pr") { this.open(cur.d); }
    else if (k === "o") { setShared("git-tab", "inbox"); run("mod.open", { name: "changes-float" }); }
    else return;
    cx.stop_propagation(); cx.notify();
  }

  // Approval detail: `gh-broker show --json` on tm-serve (read only, no tty). The view replaces the list until Esc.
  openDetail(id) {
    this.det = { list: [], idx: 0, loading: true, err: "", at: 0, busy: false, want: id };
    this.marks.clear(); this.confirm = false; this.results = null;
    this.loadDetail(this.cxRef); this.cxRef.notify();
  }

  loadDetail(cx) {
    const d = this.det; if (!d) return;
    d.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", '"$HOME/.local/bin/gh-broker" show --json'], { on: REV_HOST, timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "show failed").trim().split("\n")[0]);
        const list = JSON.parse(r.stdout);
        if (!Array.isArray(list)) throw new Error("unexpected answer from tm-serve");
        this.applyDetail(list);
      } catch (e) { if (this.det) this.det.err = clean(e.message ?? e, 200); }
      if (this.det) { this.det.loading = false; this.det.busy = false; this.det.at = Date.now(); }
      this.cxRef.notify();
    });
  }

  // Keeps the same request selected; drops a pending mark whose request changed or vanished, and pauses acting for 1 s after any change.
  applyDetail(list) {
    const d = this.det; if (!d) return;
    const sane = list.filter((q) => q && ID_RE.test(String(q.id)) && HASH_RE.test(String(q.hash)));
    const before = d.list.map((q) => q.hash).join(), curId = d.want ?? d.list[d.idx]?.id;
    let changed = d.list.length > 0 && before !== sane.map((q) => q.hash).join();
    for (const [id, m] of this.marks) { const q = sane.find((x) => x.id === id); if (!q || q.hash !== m.hash) { this.marks.delete(id); changed = true; } }
    if (changed) { this.confirm = false; this.pauseUntil = Date.now() + 1000; }
    d.list = sane; d.err = ""; d.want = null;
    const i = sane.findIndex((x) => x.id === curId);
    d.idx = i >= 0 ? i : Math.min(d.idx, Math.max(0, sane.length - 1));
  }

  // Click path: Approve marks the shown request and sends only it at once; Reject marks it and shows the confirm bar.
  markCurrent(act, cx) {
    const d = this.det, q = d?.list[d.idx];
    if (!q || this.running || Date.now() < this.pauseUntil) return;
    if (act === "a" && q.problems?.length) { notify({ title: "Cannot approve", body: "This request failed validation; reject it or leave it", level: "info" }); return; }
    this.marks.set(q.id, { act, hash: q.hash }); this.results = null;
    if (act === "a") { this.confirm = false; this.runDecide(cx); } else this.confirm = true; // approve sends at once (the key dialog on tm-serve is the safeguard); reject asks first
    cx.notify();
  }

  // A Rev draft for a PR: Enter on a drafted row reads it here (tm-serve ~/workspace/rev/docs) instead of opening the git window.
  // Read-only: queuing stays with Rev after tm's go in its session; the queued review then shows up as an approval row here.
  // Any other PR row: read-only view in the panel (o opens the git window). A parked PR shows why at the top.
  openPv(d, cat) {
    const sk = cat === "cant" ? skipOf(d) : null;
    this.pv = new PrView(this, d, sk ? { label: `Can't review · ${sk.by}`, text: sk.reason } : null);
    this.pv.load(this.cxRef); this.cxRef.notify();
  }

  openDraft(d, file, kind = "draft") {
    if (!/^[\w.-]+\/[\w.-]+$/.test(d.repo) || !/^\d+$/.test(String(d.n)) || !/^[\w.-]+\.md$/.test(file)) return this.open(d);
    const dv = (this.dv = { d, file, kind, text: "", loading: true, err: "", busy: false });
    this.cxRef.notify();
    exec("sh", ["-c", `cat "$HOME/workspace/rev/docs/${file}"`], { on: REV_HOST, timeout: 30000 })
      .then((r) => { if (this.dv !== dv) return; if (r.code !== 0) dv.err = "could not read the file"; else dv.text = clean(r.stdout, 40000); })
      .catch((e) => { if (this.dv === dv) dv.err = clean(e.message ?? e, 160); })
      .then(() => { if (this.dv === dv) dv.loading = false; this.cxRef.notify(); });
  }

  draftMode() { const m = /Verdict\W*\s*(\w+)/i.exec((this.dv?.text ?? "").split(/^##\s/m)[0]); return m && m[1].toLowerCase() === "approve" ? "--approve" : "--comment"; }

  // j/k in a draft or PR view: open the next/previous PR row of the same section (wraps), keeping the panel selection on it.
  step(dir) {
    const cur = this.dv ?? this.pv; if (!cur) return;
    const items = this.items(), at = items.find((x) => x.kind === "pr" && x.d.url === cur.d.url); if (!at) return;
    const sibs = items.filter((x) => x.kind === "pr" && x.key === at.key); if (sibs.length < 2) return;
    const nx = sibs[(sibs.indexOf(at) + dir + sibs.length) % sibs.length];
    this.sel = nx.id; this.dv = null; this.pv = null; this.activate(nx);
  }

  closeDraft() { this.dv = null; this.handle.focus(); this.cxRef.notify(); }

  dvKey(e, cx) {
    const k = e.key;
    if (e.modifiers?.alt && ["h", "j", "k", "l"].includes(k)) { leavePanel({ h: "left", j: "down", k: "up", l: "right" }[k]); cx.timer.after(150, (cx) => cx.notify()); cx.stop_propagation(); return; }
    if (k === "escape" || k === "backspace") this.closeDraft();
    else if (k === "j" || k === "down") this.step(1);
    else if (k === "k" || k === "up") this.step(-1);
    else if (k === "g") { const d = this.dv.d; this.dv = null; this.open(d); }
    else return;
    cx.stop_propagation(); cx.notify();
  }

  renderDv(t, focused) {
    const v = this.dv, mode = this.draftMode().replace(/^--/, ""), marker = v.kind === "marker";
    const section = (title) => div().px(2).pt(6).text_size(12).font_semibold().text_color(t.muted).child(title.toUpperCase());
    const mdv = (id, txt) => TextView.markdown(id, clean(txt, 40000).replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]*>/g, "")).on_link_click(() => {}).selectable(true).text_size(12).text_color(t.foreground);
    const pi = v.text.search(/^##\s+Proposed text/im), post = proposedText(v.text), notes = pi >= 0 ? v.text.slice(0, pi).trimEnd() : v.text;
    const kids = v.loading ? [div().p(8).text_size(12).text_color(t.dim).child("Loading…")]
      : v.err && !v.text ? [div().p(8).text_size(12).text_color(t.blocked).child(v.err)]
      : marker ? [mdv("inb-marker-" + v.file, v.text)]
      : [...(post ? [section("Will be posted"), v_flex().id("inb-draft-post").p(12).rounded(7).border_1().border_color(t.accent).child(mdv("inb-draft-post-" + v.file, post))] : []),
         ...(notes ? [section("Draft from rev · notes"), mdv("inb-draft-notes-" + v.file, notes)] : [])];
    return v_flex().id("inbox-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx)).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(focused ? t.accent : t.border).text_color(t.foreground)
      .child(h_flex().h(30).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(12).font_medium().text_color(t.accent).child(marker ? "Can't review" : "Draft review"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${v.d.repo.split("/")[1] ?? v.d.repo}#${v.d.n}`))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(marker ? "" : /Verdict/i.test((v.text ?? "").split(/^##\s/m)[0]) ? "verdict: " + mode : "")))
      .child(v_flex().id("inbox-draft-body").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10).children(kids))
      .child(div().flex_none().min_h(30).px(10).py(4).flex().items_center().border_t(1).border_color(t.border).child(keyHints("j/k next · g open in Git · Esc back", t)));
  }

  closeDetail() { this.det = null; this.marks.clear(); this.confirm = false; this.results = null; this.handle.focus(); }

  detKey(e, cx) {
    const k = e.key, d = this.det, n = d.list.length;
    if (e.modifiers?.alt && ["h", "j", "k", "l"].includes(k)) { leavePanel({ h: "left", j: "down", k: "up", l: "right" }[k]); cx.timer.after(150, (cx) => cx.notify()); cx.stop_propagation(); return; }
    if (k === "escape" || k === "backspace") { if (this.confirm) this.confirm = false; else this.closeDetail(); }
    else if (k === "down" || k === "j") { if (n) d.idx = (d.idx + 1) % n; this.confirm = false; }
    else if (k === "up" || k === "k") { if (n) d.idx = (d.idx - 1 + n) % n; this.confirm = false; }
    else if (k === "r") { if (!d.busy) this.loadDetail(cx); }
    else if (k === "b") { this.openGbOk(); }
    else if (k === "a" || k === "d") { this.markCurrent(k, cx); cx.stop_propagation(); return; } // same as the buttons: a sends this one, d asks to confirm a reject
    else if (k === "enter") {
      if (this.running || Date.now() < this.pauseUntil || !this.confirm) { cx.stop_propagation(); return; }
      this.runDecide(cx); // Enter confirms a pending reject
    }
    else return;
    cx.stop_propagation(); cx.notify();
  }

  // One ssh -tt per decision on a fresh connection (ControlPath=none), so the confirm-on-use dialog for the key appears every time.
  // tm-serve re-checks each hash and the item itself; nothing here approves anything by itself.
  runDecide(cx) {
    const marks = [...this.marks];
    if (!marks.every(([id, m]) => ID_RE.test(id) && HASH_RE.test(m.hash) && (m.act === "a" || m.act === "d"))) { this.marks.clear(); this.confirm = false; return; }
    const specs = marks.map(([id, m]) => `${id}:${m.hash}:${m.act === "a" ? "a" : "r"}`);
    this.running = true; this.confirm = false; this.results = null;
    exec("ssh", ["-tt", "-o", "ControlPath=none", REV_HOST, "GB_SOURCE=mod ~/.local/bin/gh-broker decide " + specs.join(" ")], { timeout: 180000 })
      .then((r) => {
        const got = new Map();
        for (const l of String(r.stdout ?? "").split(/\r?\n/)) { const m = /^RESULT (\S+) (approved|rejected|refused)(.*)$/.exec(l.trim()); if (m) got.set(m[1], m[2] + (m[2] === "refused" ? clean(m[3], 140) : "")); }
        this.results = marks.map(([id, m]) => ({ id, text: got.get(id) ?? "no answer (dialog declined or ssh failed)", want: m.act === "a" ? "approved" : "rejected" })).map((r) => ({ ...r, ok: r.text === r.want }));
      })
      .catch((e) => { this.results = marks.map(([id]) => ({ id, text: "failed: " + clean(e.message ?? e, 100), want: "" })); })
      .then(() => { this.marks.clear(); this.running = false; setShared("broker-ask", Date.now()); this.loadDetail(this.cxRef); this.cxRef.notify(); });
  }

  renderDet(t, focused) {
    const d = this.det, n = d.list.length, q = d.list[d.idx];
    const box = (cap, kids, color, capColor) => v_flex().flex_none().rounded(7).border_1().border_color(color ?? t.border).p(8).gap(3)
      .child(div().text_size(10).font_medium().text_color(capColor ?? color ?? t.accent).child(cap.toUpperCase())).children(kids);
    const kv = (key, v) => h_flex().gap(8).items_start().child(div().flex_none().w(52).text_size(11).text_color(t.dim).child(key)).child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(clean(v, 300)));
    const lines = (s, size = 12, color = t.muted) => clean(s).split("\n").map((l) => (l.trim() ? div().min_w(0).text_size(size).text_color(color).child(l) : div().h(6)));
    // Agent text rendered as markdown, defanged: images and raw HTML are dropped (no remote fetches), links are shown but never opened.
    const md = (id, s) => div().px(12).py(10).child(TextView.markdown(id, clean(s).replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]*>/g, "")).on_link_click(() => {}).selectable(true).text_size(12).text_color(t.foreground));
    const kids = [];
    if (d.err) kids.push(div().text_size(12).text_color(t.blocked).child(d.err));
    if (!q) kids.push(div().p(8).text_size(12).text_color(d.loading ? t.dim : t.muted).child(d.loading ? "Loading…" : "No approvals waiting."));
    else {
      const mark = this.marks.get(q.id);
      kids.push(h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_none().h(16).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(t.blocked).child(clean(q.kind, 20) + (q.mode ? " " + clean(q.mode, 20).replace(/^--/, "") : "")))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.accent).child(String(q.id).slice(-6)))
        .when(Boolean(mark), (el) => el.child(div().flex_none().h(16).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(mark?.act === "a" ? t.done : t.blocked).child(mark?.act === "a" ? "approve" : "reject"))));
      const facts = [kv("repo", q.repo), q.branch ? kv("branch", q.branch) : null, q.pr ? kv("PR", `#${q.pr}`) : null, q.head ? kv("head", String(q.head).slice(0, 10)) : null,
        q.base ? kv("base", q.base + (q.behind ? `  (${q.behind} behind)` : "")) : null, kv("id", q.id), kv("hash", String(q.hash).slice(0, 16))].filter(Boolean);
      kids.push(box("Request", facts));
      if (q.title || q.body) kids.push(box((q.kind === "push" ? "From agent, untrusted (plain text)" : "Text that will be posted on GitHub (untrusted, plain text)"), [...(q.title ? [div().min_w(0).text_size(13).font_semibold().text_color(t.foreground).child(clean(q.title, 300)), div().h(4)] : []), ...(q.body ? [md("inb-q-" + q.id, q.body)] : [])], t.border, t.accent));
      if (q.kind === "push") { const pc = d.list.find((x) => x.kind === "pr-create" && x.repo === q.repo && x.branch === q.branch); const pi = pc ? d.list.indexOf(pc) + 1 : 0;
        if (pc && (pc.title || pc.body)) kids.push(box(`PR text queued with this push (approval ${pi}/${n}, ${clean(pc.kind, 20)})`, [...(pc.title ? [div().min_w(0).text_size(13).font_semibold().text_color(t.foreground).child(clean(pc.title, 300)), div().h(4)] : []), ...(pc.body ? [md("inb-pc-" + pc.id, pc.body)] : [])], t.border, t.accent));
        else kids.push(box("PR text", [div().text_size(12).text_color(t.dim).child("No PR draft is queued for this branch.")], t.border)); }
      if (q.problems?.length) kids.push(box("Failed validation (cannot be approved)", q.problems.map((w) => div().text_size(12).text_color(t.blocked).child(clean(w, 200))), t.blocked));
      if (q.warnings?.length) kids.push(box("Warnings", q.warnings.map((w) => div().min_w(0).text_size(12).text_color(t.working).child(clean(w, 300))), t.working));
      if (q.head_moved) kids.push(box("Head moved", [div().text_size(12).text_color(t.blocked).child("the PR head is no longer the one this draft was written at")], t.blocked));
      if (q.commits?.length) kids.push(box(`Commits (${q.commits.length})`, q.commits.flatMap((c) => [
        h_flex().gap(8).items_start().child(div().flex_none().text_size(11).text_color(t.accent).child(clean(c.hash, 12))).child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(clean(c.subject, 300))),
        div().pl(0).min_w(0).truncate().text_size(11).text_color(t.dim).child(`by ${clean(c.author, 80)} <${clean(c.email, 120)}>`)])));
      if (q.files?.length) {
        const ta = q.files.reduce((a, f) => a + (Number(f.add) || 0), 0), td = q.files.reduce((a, f) => a + (Number(f.del) || 0), 0);
        kids.push(box(`Files (${q.files.length})  +${ta} -${td}`, q.files.map((f) => h_flex().gap(8).items_center().min_w(0)
          .child(div().flex_none().w(34).text_size(11).text_color(t.done).child("+" + clean(f.add, 8))).child(div().flex_none().w(34).text_size(11).text_color(t.blocked).child("-" + clean(f.del, 8)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(clean(f.path, 200))))));
      }
    }
    const shortId = (id) => id.slice(9, 15) + "-" + id.slice(16);
    const btn = (id, label, color, onClick) => div().id(id).flex_none().h(22).px(10).flex().items_center().rounded(6).border_1().border_color(color).cursor_pointer().text_size(12).font_medium().text_color(color).hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }).child(label);
    const what = (id) => { const x = d.list.find((y) => y.id === id); return x ? `${x.kind}${x.mode ? " " + String(x.mode).replace(/^--/, "") : ""} ${(x.repo ?? "").split("/").pop()} ${x.branch ?? (x.pr ? "#" + x.pr : "")}` : shortId(id); };
    const hint = this.running ? div().text_size(12).text_color(t.working).child("Waiting for tm-serve… answer the key dialog")
      : this.confirm ? h_flex().gap(8).items_center().min_w(0).child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.working).child(`reject: ${[...this.marks.keys()].map(what).join(", ")}`))
        .child(btn("inb-confirm", "Confirm", t.done, (cx) => this.runDecide(cx))).child(btn("inb-cancel", "Cancel", t.muted, (cx) => { this.confirm = false; cx.notify(); }))
      : q && !this.marks.size ? h_flex().gap(8).items_center().min_w(0)
        .child(btn("inb-approve", "Approve", t.done, (cx) => this.markCurrent("a", cx))).child(btn("inb-reject", "Reject", t.blocked, (cx) => this.markCurrent("d", cx)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child("Approve sends this one · j/k next · Esc back"))
      : keyHints(this.hintText(), t);
    if (this.results) kids.unshift(box("Result", this.results.map((r) => div().min_w(0).text_size(12).text_color(r.ok ? t.done : t.blocked).child(`${shortId(r.id)}  ${clean(r.text, 120)}`)), t.border));
    return v_flex().id("inbox-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx)).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(focused ? t.accent : t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(30).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(12).font_medium().text_color(t.accent).child(n ? `Approval ${d.idx + 1}/${n}` : "Approvals"))
        .child(div().flex_1()).child(div().flex_none().text_size(11).text_color(t.dim).child(d.busy ? "reading…" : "")))
      .child(v_flex().id("inbox-det-body").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(6).children(kids))
      .child(div().flex_none().min_h(30).px(10).py(4).flex().items_center().border_t(1).border_color(t.border).child(hint));
  }

  hintText() { return this.confirm ? "Enter confirm · Esc cancel" : "a approve (sends) · d reject · j/k next · r refresh · b gb-ok · Esc back"; }

  after150(cmd) { this.cxRef?.timer.after(150, () => run(cmd)); }

  activate(it) {
    if (it.kind === "pr") {
      const key = keyOf(it.d), f = this.draftFiles.get(key), mf = this.draftFiles.get("skip:" + key);
      if (f && it.cat === "draft") this.openDraft(it.d, f); else if (mf && it.cat === "cant" && !(shared("pr-skip") || {})[key]) this.openDraft(it.d, mf, "marker"); else this.openPv(it.d, it.cat);
    }
    else if (it.kind === "appr") this.openDetail(it.q.id);
    else if (it.kind === "health") setShared("broker-ask", Date.now());
    else if (it.kind === "srv") this.tunnel(it.x);
    else if (it.kind === "dev") exec("xdg-open", [`http://localhost:${it.l.port}`]).catch(() => {});
    else if (it.kind === "job") this.openSched(it.j, this.cxRef);
    else if (it.kind === "bm") this.startBm(it.b, this.cxRef);
    else { if (it.k) setShared("memo-open", it.k.id); run("mod.open", { name: "memo-tm" }); }
  }

  // Footer: only the keys that work on the selected row (plus Esc), so the line stays short as sections grow.
  hintsFor(it) {
    const esc = " · Esc leave";
    if (!it) return "j/k move" + esc;
    if (it.head) return "Enter fold · a fold all · j/k move" + esc;
    switch (it.kind) {
      case "pr": return it.cat === "draft" ? "Enter read · u can't review · o git" + esc : it.cat === "cant" ? "Enter read · u undo · o git" + esc : it.cat === "review" ? "Enter read · u can't review · o git" + esc : "Enter read · o git · r refresh" + esc;
      case "skip": return "Enter save reason · Esc cancel";
      case "appr": return "Enter details · b gb-ok" + esc;
      case "health": return "Enter refresh" + esc;
      case "task": return "Enter open · x done · d delete · n new" + esc;
      case "more": return "Enter open Memo" + esc;
      case "bm": return "Enter start · e edit · d remove · n new" + esc;
      case "dev": return "Enter open · r restart · s stop · " + (it.l.bm ? "e edit · o output" : "b bookmark") + " · n new" + esc;
      case "srv": return "Enter tunnel · s stop" + esc;
      case "job": return "Enter edit · Space on/off · r run · n new" + esc;
      default: return "j/k move" + esc;
    }
  }

  // Opens gb-ok on tm-serve in a new tab of tm's own terminal: the tty there is the approval boundary, so the mod never approves.
  openGbOk() {
    if (terminals().some((t) => (t.state ?? "live") === "live" && t.name === "gb-ok")) return notify({ title: "gb-ok is already open", body: "Answer it in its tab", level: "info" });
    run("terminal.open", { argv: ["ssh", "-t", "tm-serve", "exec ~/.local/bin/gb-ok"], place: "tab", name: "gb-ok" });
    this.cxRef?.timer.after(20000, () => setShared("broker-ask", Date.now()));
  }

  open(d) {
    setShared("git-open", { repo: d.repo, n: d.n, url: d.url, title: d.title });
    run("mod.open", { name: "changes-float" });
  }

  render(cx) {
    const t = theme(), inb = this.inb, s = inb ? sections(inb) : null, focused = this.handle.is_focused();
    if (this.dv) return this.renderDv(t, focused);
    if (this.pv) return this.pv.render(t, focused);
    if (this.schedv) return this.schedv.render(t, focused, cx);
    if (this.det) return this.renderDet(t, focused);
    const hideQ = this.queuedPrs(), vis = (l) => l.filter((d) => !hideQ.has(this.prKey(d.repo, d.n)));
    const total = s ? vis(s.fix).length + vis(s.drafted).length + vis(s.toReview).length + vis(s.rerev).length + vis(s.talk).length + vis(s.ready).length : 0;
    const lateN = (this.tasks ?? []).filter((k) => k.due && k.due.slice(0, 10) <= ymd(new Date())).length;
    const iconBtn = (id, text, onClick) => div().id(id).w(24).h(24).flex().items_center().justify_center().flex_none().rounded(6).cursor_pointer().text_size(13).text_color(t.muted).hover((x) => x.bg(t.hover)).on_click(onClick).child(text);
    const chip = (text, color) => div().flex_none().h(16).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(color).child(text);
    const colorOf = { draft: t.accent, cant: t.dim, fix: t.blocked, review: t.blocked, rerev: t.blocked, talk: t.working, ready: t.done, okd: t.done, overdue: t.blocked, today: t.working, running: t.done, stopped: t.dim, on: t.done, pending: t.blocked, wait: s && s.wait.some((d) => Date.now() - Date.parse(d.updatedAt) > WAIT_DAYS * DAY) ? t.working : t.dim };
    const ciTail = (d) => (d.ci === "fail" ? "CI failing" : d.decision === "CHANGES_REQUESTED" ? "changes asked" : "");
    const tailOf = { fix: ciTail, review: (d) => (Date.now() - Date.parse(d.createdAt) > 3 * DAY ? "waiting" : ""), rerev: (d) => d.flag, wait: (d) => (Date.now() - Date.parse(d.updatedAt) > WAIT_DAYS * DAY ? "stale" : "") };
    const row = (it) => {
      const d = it.d, short = d.repo.split("/")[1] ?? d.repo, fresh = d.act > seenAt(d), on = focused && this.sel === it.id, tail = tailOf[it.cat]?.(d);
      return v_flex().id(it.id).flex_none().px(10).py(5).gap(2).rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_none().text_size(11).text_color(t.accent).child(`${short} #${d.n}`))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(d.author)))
        .child(div().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(d.title))
        .when(it.cat === "cant", (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${skipOf(d)?.by ?? "tm"}: ${skipOf(d)?.reason ?? ""}`)))
        .child(h_flex().gap(5).items_center().min_w(0)
          .child(chip(LABEL[it.cat], it.cat === "wait" ? t.dim : colorOf[it.cat]))
          .when(fresh && it.cat !== "talk", (el) => el.child(chip("new", t.working)))
          .when(Boolean(tail), (el) => el.child(chip(tail, t.dim)))
          .child(chip(age(d.createdAt), t.dim)));
    };
    const todayS = ymd(new Date());
    const trow = (it) => {
      const k = it.k, on = focused && this.sel === it.id, due = (k.due || "").slice(0, 10), late = due && due < todayS, tod = due === todayS;
      const box = div().id("cb:" + it.id).flex_none().w(14).h(14).rounded(5).border_1().border_color(on ? t.accent : t.dim).cursor_pointer().hover((x) => x.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.complete(k, cx); });
      return h_flex().id(it.id).flex_none().px(10).py(4).gap(7).items_center().rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(box)
        .child(chip((k.cal || "").toUpperCase(), t.accent))
        .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(k.title))
        .when(k.prio === 1, (el) => el.child(div().flex_none().text_size(11).font_semibold().text_color(t.blocked).child("!")))
        .when(this.armed === "del" + k.id, (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("press d again to delete")))
        .when(Boolean(due) && this.armed !== "del" + k.id, (el) => el.child(div().flex_none().text_size(11).text_color(late ? t.blocked : tod ? t.working : t.dim).child(late ? `overdue ${due.slice(5)}` : tod ? "today" : due.slice(5))));
    };
    const drow = (it) => {
      const l = it.l, on = focused && this.sel === it.id, id = "d:" + l.pid + ":" + l.port, ask = this.armed === "stop" + id ? "press s again to stop" : this.armed === "restart" + id ? "press r again to restart" : "";
      const btn = (key, glyph, what) => div().id(key + it.id).flex_none().w(20).h(20).flex().items_center().justify_center().rounded(5).cursor_pointer().text_size(12).text_color(t.dim).hover((x) => x.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.act(l, what, cx); }).child(glyph);
      return v_flex().id(it.id).flex_none().px(10).py(4).gap(1).rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(h_flex().gap(4).items_center().min_w(0)
          .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(this.bmName(l)))
          .child(btn("rs", "↻", "restart")).child(btn("st", "✕", "stop")))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_none().text_size(11).text_color(t.accent).child(`:${l.port}`))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(ask ? "" : tidy(l)))
          .when(Boolean(ask), (el) => el.child(div().flex_1().text_size(11).text_color(t.blocked).child(ask)))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(dage(l.up))));
    };
    const vrow = (it) => {
      const x = it.x, on = focused && this.sel === it.id, mark = "srv" + x.type + x.id, ask = this.armed === mark ? "press s again to stop" : "";
      const btn = (key, glyph, fn) => div().id(key + it.id).flex_none().w(20).h(20).flex().items_center().justify_center().rounded(5).cursor_pointer().text_size(12).text_color(t.dim).hover((y) => y.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(glyph);
      return v_flex().id(it.id).flex_none().px(10).py(4).gap(1).rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((y) => y.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(h_flex().gap(4).items_center().min_w(0)
          .child(div().w(7).h(7).flex_none().rounded(4).bg(x.up ? t.done : t.dim))
          .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(x.type === "dev" ? (x.up ? x.text || "dev server" : "dev server (dead)") : `mongo ${x.id}`))
          .when(x.type === "dev" && x.up, (el) => el.child(btn("tn", "⇄", () => this.tunnel(x))))
          .child(btn("ss", "✕", (cx) => this.stopServe(x, cx))))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_none().text_size(11).text_color(t.accent).child(x.type === "dev" ? `:${x.id}` : x.id))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(ask ? t.blocked : t.dim).child(ask || `tm-serve${x.type === "mongo" && x.up ? " · " + x.text : ""}`)));
    };
    const jrow = (it) => {
      const j = it.j, on = focused && this.sel === it.id, nx = j.enabled && j.next?.[0], bad = j.last && j.last.code !== 0;
      return h_flex().id(it.id).flex_none().px(10).py(4).gap(7).items_center().rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(div().id("jt" + it.id).w(15).h(20).flex().items_center().justify_center().flex_none().rounded(5).cursor_pointer().hover((x) => x.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.toggleJob(j, cx); }).child(div().w(7).h(7).rounded(4).bg(j.enabled ? t.done : t.border)))
        .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : j.enabled ? t.muted : t.dim).child(j.name))
        .when(bad, (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("failed")))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(nx ? nextWhen(nx) : "off"))
        .child(div().id("jr" + it.id).flex_none().w(20).h(20).flex().items_center().justify_center().rounded(5).cursor_pointer().text_size(11).text_color(t.dim).hover((x) => x.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.runJob(j, cx); }).child("▶"));
    };
    const brow = (it) => {
      const b = it.b, on = focused && this.sel === it.id, starting = Boolean(this.terminalFor(b.id));
      return v_flex().id(it.id).flex_none().px(10).py(4).gap(1).rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(h_flex().gap(4).items_center().min_w(0)
          .child(div().flex_1().min_w(0).truncate().text_color(on ? t.foreground : t.dim).child(b.name))
          .child(div().flex_none().h(20).px(8).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(starting ? t.dim : t.accent).child(starting ? "starting…" : "Start")))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`stopped · ${(b.folder ?? "").replace(/^\/home\/[^/]+/, "~")}`));
    };
    const arow = (it) => {
      const q = it.q, on = focused && this.sel === it.id, pr = q.pr ? this.prFor(q.repo, q.pr) : null;
      const where = (q.repo ?? "").split("/").pop() + (q.pr ? ` #${q.pr}` : q.branch ? ` ${q.branch}` : "");
      return v_flex().id(it.id).flex_none().px(10).py(5).gap(2).rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click(() => this.activate(it))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().min_w(0).truncate().text_size(11).text_color(t.accent).child(where))
          .when(Boolean(pr?.author), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(pr.author))))
        .child(div().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(q.title || pr?.title || `${q.kind} request`))
        .child(h_flex().gap(5).items_center().min_w(0)
          .child(chip(q.kind + (q.mode ? " " + q.mode.replace(/^--/, "") : ""), t.blocked))
          .child(chip(String(q.id).slice(-6), t.dim))
          .child(chip(age(new Date(q.at).toISOString()), t.dim)));
    };
    const hrow = (it) => {
      const b = it.bk, bad = !b.ok; // only an unreachable server is red; an old sync is just information
      const text = !b.ok ? "tm-serve not reachable" : b.syncAt ? `broker: last sync ${age(new Date(b.syncAt).toISOString())} ago` : "broker: no sync logged";
      return h_flex().id(it.id).flex_none().px(10).py(3).gap(6).items_center().child(div().w(7).h(7).flex_none().rounded(4).bg(bad ? t.blocked : t.dim)).child(div().min_w(0).truncate().text_size(11).text_color(bad ? t.blocked : t.dim).child(text));
    };
    const more = (it) => div().id(it.id).px(10).py(4).text_size(11).text_color(t.dim).child(it.text);
    const head = (it) => {
      const on = focused && this.sel === it.id, open = !this.folded.has(it.key);
      return h_flex().id(it.id).flex_none().mt(4).px(10).h(26).gap(6).items_center().rounded(7).cursor_pointer().bg(on ? t.selected : t.background).hover((x) => x.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => { this.sel = it.id; this.fold(it.key, cx); })
        .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
        .child(div().flex_none().text_size(12).font_semibold().text_color(t.muted).child(it.name.toUpperCase()))
        .child(div().flex_none().text_size(12).font_semibold().text_color(t.foreground).child(String(it.n)))
        .child(h_flex().pl(6).gap(8).items_center().min_w(0).overflow_hidden().children(it.counts.map(([k, n]) => h_flex().gap(3).items_center().flex_none().child(div().text_size(11).font_semibold().text_color(colorOf[k]).child(String(n))).child(div().text_size(11).text_color(t.dim).child(LABEL[k])))))
        .when(it.key === "dev" || it.key === "sched", (e) => e.child(div().flex_1().min_w(0)).child(div().id("add-" + it.key).flex_none().h(18).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).cursor_pointer().text_size(11).text_color(t.muted).hover((x) => x.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { if (it.key === "dev") this.openForm(null, null, cx); else this.openSched(null, cx); cx.stop_propagation(); }).child(it.key === "dev" ? "+ bookmark" : "+ schedule")));
    };
    const items = this.items();
    // Explicit height (a scroll container will not shrink to its content): headers 31px, schedule rows 29px, server rows 47px, capped.
    const bkNow = shared("broker"), pinWant = (bkNow ? 34 : 14) + items.filter((it) => PINNED.includes(it.key)).reduce((a, it) => a + (it.head ? 33 : it.kind === "devform" ? 175 : it.kind === "dev" || it.kind === "bm" || it.kind === "srv" ? 50 : 31), 0), pinH = Math.min(520, pinWant), pinCapped = pinWant > 520;
    const addRow = h_flex().id("inbox-add-row").flex_none().px(6).py(4).gap(6).items_center().rounded(7).border_1().border_color(t.accent).bg(t.raised)
      .child(div().id("inbox-add-cal").flex_none().h(18).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).cursor_pointer().text_size(11).text_color(t.accent)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.cycleCal(cx)).child(this.cal.toUpperCase()))
      .child(Input.new(this.addState).flex_1().min_w(0).h(24).text_size(12.8).text_color(t.foreground));
    const skipRow = h_flex().id("inbox-skip-row").flex_none().px(6).py(4).gap(6).items_center().rounded(7).border_1().border_color(t.accent).bg(t.raised)
      .child(div().flex_none().h(18).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(t.accent).child(this.skipping ? `#${this.skipping.n}` : ""))
      .child(Input.new(this.skipState).flex_1().min_w(0).h(24).text_size(12.8).text_color(t.foreground));
    const draw = (it) => (it.head ? head(it) : it.kind === "skip" ? skipRow : it.kind === "devform" ? this.devf.render(t) : it.kind === "add" ? addRow : it.kind === "appr" ? arow(it) : it.kind === "health" ? hrow(it) : it.kind === "task" ? trow(it) : it.kind === "dev" ? drow(it) : it.kind === "srv" ? vrow(it) : it.kind === "bm" ? brow(it) : it.kind === "job" ? jrow(it) : it.kind === "more" ? more(it) : row(it));
    return v_flex().id("inbox-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx)).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(focused ? t.accent : t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(30).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().id("inbox-title").font_semibold().cursor_pointer().on_click(() => { setShared("git-tab", "inbox"); run("mod.open", { name: "changes-float" }); }).child("Inbox"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(s ? (total + lateN ? `${total + lateN} need you` : "all clear") : ""))
        .child(iconBtn("inbox-add", "+", (_e, cx) => this.startAdd(cx)))
        .child(iconBtn("inbox-refresh", "↻", () => setShared("inbox-ask", Date.now()))))
      .child(v_flex().id("inbox-body").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(1).children(items.filter((it) => !PINNED.includes(it.key)).flatMap((it, i, arr) => it.head && i > 0 && GROUP[arr[i - 1].key] !== GROUP[it.key] ? [div().flex_none().px(6).py(5).child(div().h(1).bg(t.border)), draw(it)] : [draw(it)]))
        .when(this.err && !s, (el) => el.child(div().p(8).text_size(12).text_color(t.blocked).child(this.err)))
        .when(!s && !this.err, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("Loading…")))
        .when(Boolean(s) && items.length === 0, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("Nothing needs you right now.")))
        .when(Boolean(s) && s.covered > 0, (el) => el.child(div().px(10).pt(10).text_size(11).text_color(t.dim).child(`${s.covered} more already approved by others`)))
        .when(Boolean(this.err && s), (el) => el.child(div().px(10).pt(8).text_size(11).text_color(t.blocked).child(this.err))))
      .when(items.some((it) => PINNED.includes(it.key)) || Boolean(bkNow), (el) => el.child(v_flex().id("inbox-pinned").flex_none().h(pinH).when(pinCapped, (e) => e.overflow_y_scrollbar()).when(!pinCapped, (e) => e.overflow_hidden()).px(8).pb(6).pt(2).gap(1).border_t(1).border_color(t.border).children([...items.filter((it) => PINNED.includes(it.key)).map(draw), ...(bkNow ? [hrow({ id: "k:health", bk: bkNow })] : [])])))
      .child(div().flex_none().h(26).px(14).flex().items_center().border_t(1).border_color(focused ? t.border : t.background).truncate().text_size(11).text_color(t.dim).child(focused ? keyHints(this.hintsFor(items.find((x) => x.id === this.sel)), t) : ""));
  }
}
