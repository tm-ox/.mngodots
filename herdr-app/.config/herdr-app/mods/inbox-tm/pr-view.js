// Read-only PR view inside the Inbox panel: one `gh pr view` per open (cached 60 s), no polling, no actions.
// Approve / comment / merge and the diff stay in the git window (o). Everything from GitHub is client data: control
// characters are stripped, images and html removed, links inert.
import { div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { exec } from "herdr";
import { leavePanel, clean, keyHints } from "./lib.js";

const FIELDS = "number,title,body,author,state,isDraft,mergeable,reviewDecision,reviewRequests,reviews,comments,statusCheckRollup,files,additions,deletions,headRefName,baseRefName,labels,createdAt,updatedAt,url";
const cache = new Map(); // url -> { at, data }
const age = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s >= 86400 ? `${Math.floor(s / 86400)}d` : s >= 3600 ? `${Math.floor(s / 3600)}h` : `${Math.max(1, Math.floor(s / 60))}m`; };
const md = (txt) => clean(txt, 6000).replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]*>/g, "");

export class PrView {
  // host: the panel (needs .open(d), .handle, .cxRef). d: the inbox row. note: optional { label, text } shown first (why it is parked).
  constructor(host, d, note) { this.host = host; this.d = d; this.note = note ?? null; this.data = null; this.err = ""; this.loading = false; }

  load(cx, force) {
    const d = this.d, c = cache.get(d.url);
    if (c && !force && Date.now() - c.at < 60000) { this.data = c.data; return; }
    if (!/^[\w.-]+\/[\w.-]+$/.test(d.repo) || !/^\d+$/.test(String(d.n))) { this.err = "unexpected repo or number"; return; }
    if (c) this.data = c.data; // show the old copy while refreshing
    this.loading = true; this.err = ""; cx.notify();
    exec("gh", ["pr", "view", String(d.n), "-R", d.repo, "--json", FIELDS], { timeout: 30000 })
      .then((r) => { if (r.code !== 0) throw new Error((r.stderr || r.stdout || "gh pr view failed").trim().split("\n")[0]); this.data = JSON.parse(r.stdout); cache.set(d.url, { at: Date.now(), data: this.data }); })
      .catch((e) => { this.err = clean(e.message ?? e, 160); })
      .then(() => { this.loading = false; this.host.cxRef.notify(); });
  }

  close(cx) { this.host.pv = null; this.host.handle.focus(); cx.notify(); }

  key(e, cx) {
    const k = e.key;
    if (e.modifiers?.alt && ["h", "j", "k", "l"].includes(k)) { leavePanel({ h: "left", j: "down", k: "up", l: "right" }[k]); cx.timer.after(150, (cx) => cx.notify()); cx.stop_propagation(); return; }
    if (k === "escape" || k === "backspace") this.close(cx);
    else if (k === "j" || k === "down") this.host.step(1);
    else if (k === "k" || k === "up") this.host.step(-1);
    else if (k === "o") { const d = this.d; this.host.pv = null; this.host.open(d); }
    else if (k === "r") this.load(cx, true);
    else return;
    cx.stop_propagation(); cx.notify();
  }

  render(t, focused) {
    const d = this.d, p = this.data, short = d.repo.split("/")[1] ?? d.repo, uid = `${short}-${d.n}-${p?.updatedAt ?? ""}-`;
    const chip = (text, color) => div().flex_none().h(16).px(6).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(color ?? t.dim).child(text);
    const section = (title, n) => h_flex().gap(6).items_center().px(2).pt(6).child(div().text_size(12).font_semibold().text_color(t.muted).child(title.toUpperCase())).when(n != null, (e) => e.child(div().text_size(12).font_semibold().text_color(t.foreground).child(String(n))));
    const mdv = (id, txt) => TextView.markdown(id, md(txt)).on_link_click(() => {}).selectable(true).text_size(12).text_color(t.foreground);
    const line = (a, b, color) => h_flex().gap(8).items_center().min_w(0).child(div().flex_none().text_size(11).text_color(t.accent).child(a)).child(div().flex_1().min_w(0).truncate().text_size(12).text_color(color ?? t.muted).child(b));
    const kids = [];
    if (this.note) kids.push(v_flex().id("pv-note").p(10).gap(4).rounded(7).border_1().border_color(t.accent)
      .child(div().text_size(11).font_semibold().text_color(t.accent).child(this.note.label.toUpperCase())).child(mdv(uid + "note", this.note.text)));
    if (!p) kids.push(div().p(8).text_size(12).text_color(this.err ? t.blocked : t.dim).child(this.err || "Loading…"));
    else {
      const checks = (p.statusCheckRollup ?? []), bad = checks.filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(c.conclusion || c.state)), run = checks.filter((c) => c.status && c.status !== "COMPLETED" || c.state === "PENDING");
      const reviews = new Map(); for (const r of p.reviews ?? []) if (r.state !== "PENDING") reviews.set(r.author?.login ?? "?", r.state);
      const asked = (p.reviewRequests ?? []).map((r) => r.login ?? r.name ?? "?");
      const files = p.files ?? [], comments = (p.comments ?? []).slice(-5);
      kids.push(v_flex().gap(4).child(div().text_color(t.foreground).child(clean(p.title, 200)))
        .child(h_flex().gap(5).items_center().min_w(0).overflow_hidden()
          .child(chip(p.isDraft ? "draft" : String(p.state).toLowerCase(), p.state === "MERGED" ? t.done : t.muted))
          .child(chip(p.reviewDecision ? p.reviewDecision.toLowerCase().replace("_", " ") : "no decision", p.reviewDecision === "APPROVED" ? t.done : p.reviewDecision === "CHANGES_REQUESTED" ? t.blocked : t.dim))
          .child(chip(bad.length ? `CI ${bad.length} failing` : run.length ? "CI running" : checks.length ? "CI passing" : "no CI", bad.length ? t.blocked : run.length ? t.working : t.dim))
          .when(p.mergeable === "CONFLICTING", (e) => e.child(chip("conflicts", t.blocked)))
          .child(chip(age(p.createdAt), t.dim)))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${clean(p.author?.login, 40)} · ${clean(p.headRefName, 60)} → ${clean(p.baseRefName, 40)} · +${p.additions} -${p.deletions} · ${p.files?.length ?? 0} files`)));
      if (p.body?.trim()) kids.push(section("Description"), mdv(uid + "body", p.body));
      if (reviews.size || asked.length) kids.push(section("Reviews"), ...[...reviews].map(([who, st]) => line(who, st.toLowerCase().replace("_", " "), st === "APPROVED" ? t.done : st === "CHANGES_REQUESTED" ? t.blocked : t.muted)), ...asked.map((who) => line(who, "requested", t.dim)));
      if (bad.length) kids.push(section("Failing checks", bad.length), ...bad.slice(0, 8).map((c) => line("✕", clean(c.name || c.context, 80), t.blocked)));
      if (files.length) kids.push(section("Files", files.length), ...files.slice(0, 40).map((f) => h_flex().gap(8).items_center().min_w(0).child(div().flex_none().w(34).text_size(11).text_color(t.done).child("+" + f.additions)).child(div().flex_none().w(34).text_size(11).text_color(t.blocked).child("-" + f.deletions)).child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(clean(f.path, 160)))), ...(files.length > 40 ? [div().text_size(11).text_color(t.dim).child(`+${files.length - 40} more in the git window`)] : []));
      if (comments.length) kids.push(section("Latest comments", p.comments.length), ...comments.map((c, i) => v_flex().gap(2).child(div().text_size(11).text_color(t.dim).child(`${clean(c.author?.login, 40)} · ${age(c.createdAt)}`)).child(mdv(uid + "c" + i, clean(c.body, 800)))));
      if (this.err) kids.push(div().text_size(11).text_color(t.blocked).child(this.err));
    }
    return v_flex().id("inbox-panel").track_focus(this.host.handle).on_key_down((e, cx) => this.host.key(e, cx)).size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(focused ? t.accent : t.border).text_color(t.foreground)
      .child(h_flex().h(30).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(12).font_medium().text_color(t.accent).child("Pull request"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${short}#${d.n}`))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(this.loading ? "reading…" : "")))
      .child(v_flex().id("inbox-pv-body").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(8).children(kids))
      .child(div().flex_none().min_h(30).px(10).py(4).flex().items_center().border_t(1).border_color(t.border).child(keyHints("j/k next · o open in Git · r refresh · Esc back", t)));
  }
}
