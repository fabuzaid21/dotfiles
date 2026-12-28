// Linear issues I delegated to FD Factory, grouped by where they are, and the Triage
// follow-ups the Factory filed for me.
// Reads a Linear personal API key from ~/.config/linear/api-key (lin_api_...), and gets the
// review status of linked PRs from `gh api graphql` (whatever account `gh auth` uses).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, readTextFile, theme, checking, window, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Folded to a rail, like the shipped sidebar mods: they go by the sidebar's width.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const FACTORY_USER = "644fc5e1-f285-4098-aa4f-ad3b01501217"; // FD Factory app user
const KEY_FILE = "~/.config/linear/api-key";
const REFRESH_MS = 120000;
const DONE_WINDOW_DAYS = 7;

// delegated: my issues the Factory is working on.
// followups: issues the Factory filed (docs checks after a release, #fd-factory-tickets
// reports) that sit in Triage and are assigned to me or mention me (a mention subscribes).
// related: every issue I ever delegated, with its sub-issues and related issues; the
// Factory-filed ones in Triage are follow-ups too (often unassigned, e.g. a reviewer's
// finding on one of my PRs). Linear can't filter on relations, so this is matched here.
const QUERY = `query FactoryIssues($since: DateTimeOrDuration!) {
  delegated: issues(
    first: 100
    orderBy: updatedAt
    filter: {
      assignee: { isMe: { eq: true } }
      delegate: { id: { eq: "${FACTORY_USER}" } }
      or: [
        { state: { type: { nin: ["completed", "canceled"] } } }
        { completedAt: { gt: $since } }
      ]
    }
  ) {
    nodes {
      identifier title url updatedAt
      state { name type color }
      attachments { nodes { url sourceType } }
    }
  }
  followups: issues(
    first: 100
    orderBy: createdAt
    filter: {
      creator: { id: { eq: "${FACTORY_USER}" } }
      state: { type: { eq: "triage" } }
      or: [
        { assignee: { isMe: { eq: true } } }
        { subscribers: { isMe: { eq: true } } }
      ]
    }
  ) {
    nodes {
      identifier title url createdAt
      state { name type color }
      assignee { isMe }
      labels { nodes { name } }
    }
  }
  related: issues(
    first: 250
    filter: {
      assignee: { isMe: { eq: true } }
      delegate: { id: { eq: "${FACTORY_USER}" } }
    }
  ) {
    nodes {
      identifier
      children(filter: { state: { type: { eq: "triage" } } }) { nodes { ...Followup } }
      relations { nodes { relatedIssue { ...Followup } } }
      inverseRelations { nodes { issue { ...Followup } } }
    }
  }
}

fragment Followup on Issue {
  identifier title url createdAt
  state { name type color }
  creator { id }
  assignee { isMe }
  labels { nodes { name } }
}`;

// Direct follow-ups, then Factory-filed Triage issues linked to one of my delegated
// issues (tagged with `via`), newest first, each once.
function mergeFollowups(direct, related) {
  const byId = new Map(direct.map((i) => [i.identifier, i]));
  for (const mine of related) {
    const linked = [
      ...mine.children.nodes,
      ...mine.relations.nodes.map((r) => r.relatedIssue),
      ...mine.inverseRelations.nodes.map((r) => r.issue),
    ];
    for (const i of linked) {
      if (i.state.type !== "triage" || i.creator?.id !== FACTORY_USER || byId.has(i.identifier)) continue;
      byId.set(i.identifier, { ...i, via: mine.identifier });
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

const SECTIONS = [
  { id: "started", label: "In flight", source: "delegated", types: ["started"] },
  { id: "queued", label: "Queued", source: "delegated", types: ["triage", "backlog", "unstarted"] },
  { id: "followups", label: "Follow-ups", source: "followups" },
  { id: "done", label: `Done (${DONE_WINDOW_DAYS}d)`, source: "delegated", types: ["completed"] },
];

// What a follow-up is about: its repo label, else a docs check, else nothing.
function kindOf(issue) {
  const repo = issue.labels?.nodes?.find((l) => l.name.startsWith("repo:"));
  if (repo) return repo.name.slice(5);
  return issue.title.startsWith("Docs check:") ? "docs check" : null;
}

function ago(iso) {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const prsOf = (issue) =>
  (issue.attachments?.nodes ?? []).map((a) => a.url).filter((url) => /github\.com\/.+\/pull\/\d+/.test(url));

const REVIEW = {
  APPROVED: { label: "approved", color: "done" },
  CHANGES_REQUESTED: { label: "changes requested", color: "blocked" },
  REVIEW_REQUIRED: { label: "needs review", color: "dim" },
};

// Map from PR url to {state, isDraft, reviewDecision}. gh exits non-zero if any one PR can't
// be read but still prints the rest, so only a reply with no data at all is an error.
async function fetchPrs(urls) {
  if (!urls.length) return new Map();
  const fields = urls.map((url, i) =>
    `p${i}: resource(url: ${JSON.stringify(url)}) { ... on PullRequest { state isDraft reviewDecision } }`);
  const res = await exec("gh", ["api", "graphql", "-f", `query=query { ${fields.join(" ")} }`]);
  let data = null;
  try { data = JSON.parse(res.stdout).data; } catch {}
  if (!data) throw new Error(res.stderr.trim() || `gh exited ${res.code}`);
  return new Map(urls.map((url, i) => [url, data[`p${i}`]]).filter(([, pr]) => pr?.state));
}

export default class LinearFactory extends View {
  init(_props, cx) {
    this.data = null; // { delegated: [], followups: [] }
    this.prs = new Map(); // PR url -> review status
    this.prError = null;
    this.error = null;
    this.loading = false;
    this.fetchedAt = null;
    this.folded = new Set(["done"]);
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const path = KEY_FILE.replace("~", home());
        const raw = await readTextFile(path);
        const key = raw?.trim();
        if (!key) throw new Error(`No API key in ${path} (read ${raw == null ? "nothing" : `${raw.length} chars`}). Put a Linear personal API key there.`);
        const since = new Date(Date.now() - DONE_WINDOW_DAYS * 86400000).toISOString();
        const res = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: key },
          body: JSON.stringify({ query: QUERY, variables: { since } }),
        });
        const body = await res.json();
        if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
        if (!res.ok) throw new Error(`Linear returned HTTP ${res.status}`);
        this.data = {
          delegated: body.data.delegated.nodes,
          followups: mergeFollowups(body.data.followups.nodes, body.data.related.nodes),
        };
        this.error = null;
        this.fetchedAt = Date.now();
        cx.notify(); // show the issues without waiting for GitHub
        try {
          this.prs = await fetchPrs([...new Set(this.data.delegated.flatMap(prsOf))]);
          this.prError = null;
        } catch (e) {
          this.prs = new Map(); // no status beats a stale "approved"
          this.prError = String(e?.message ?? e);
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  open(url) {
    exec("open", [url]);
  }

  header(t) {
    const count = this.data && this.data.delegated.filter((i) => i.state.type !== "completed").length + this.data.followups.length;
    return h_flex()
      .h(41).px(16).pt(14).pb(5).gap(8).items_center().flex_none()
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Factory"))
      .when(count != null, (el) => el.child(div().text_size(11).text_color(t.dim).child(String(count))))
      .child(div().flex_1())
      .when(this.fetchedAt != null && !this.loading, (el) =>
        el.child(div().text_size(11).text_color(t.dim).child(ago(new Date(this.fetchedAt).toISOString()))))
      .child(
        div().id("refresh").p(4).rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.refresh(cx))
          .child(this.loading
            ? svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.muted).spin(900)
            : svg("mods/workspace-chrome/clock.svg").size(13).text_color(t.muted)));
  }

  row(t, issue) {
    // An issue can link several PRs: prefer the open one, and only it gets a review status.
    const urls = prsOf(issue);
    const openPr = urls.find((url) => this.prs.get(url)?.state === "OPEN");
    const pr = openPr ?? urls[0] ?? null;
    const status = this.prs.get(openPr);
    const review = status?.isDraft ? { label: "draft", color: "dim" } : REVIEW[status?.reviewDecision];
    const followup = issue.createdAt != null;
    const kind = followup ? kindOf(issue) : null;
    const title = followup ? issue.title.replace(/^Docs check:\s*/, "") : issue.title;
    return h_flex()
      .id(`issue-${issue.identifier}`)
      .mx(6).px(8).py(5).gap(8).rounded(7).items_start().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.open(issue.url))
      .child(div().mt(4).w(8).h(8).rounded(4).flex_none().bg(issue.state.color))
      .child(
        v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_size(12.5).text_color(t.foreground).truncate().child(title))
          .child(
            h_flex().gap(6).text_size(11).text_color(t.dim)
              .child(div().child(issue.identifier))
              .when(followup, (el) => el
                .when(kind != null, (el) => el.child(div().text_color(t.muted).child(kind)))
                .when(issue.via != null, (el) => el.child(div().text_color(t.accent).child(`↳ ${issue.via}`)))
                .when(issue.via == null && issue.assignee?.isMe !== true, (el) => el.child(div().text_color(t.accent).child("mentioned"))))
              // The review status replaces the state name: there's no room for both, and the
              // dot still has the state's color.
              .when(!followup, (el) => el.child(review
                ? div().flex_none().text_color(t[review.color]).child(review.label)
                : div().child(issue.state.name)))
              .child(div().child(ago(issue.updatedAt ?? issue.createdAt)))
              .when(pr != null, (el) =>
                el.child(
                  div().id(`pr-${issue.identifier}`).text_color(t.accent).cursor_pointer()
                    .on_click((_e, cx) => { cx.stop_propagation(); this.open(pr); })
                    .child(`PR #${pr.match(/\/pull\/(\d+)/)[1]}`)))));
  }

  section(t, s) {
    const items = (this.data?.[s.source] ?? []).filter((i) => !s.types || s.types.includes(i.state.type));
    if (!items.length) return null;
    const folded = this.folded.has(s.id);
    return v_flex().gap(1)
      .child(
        h_flex().id(`sec-${s.id}`).px(12).pt(10).pb(4).gap(6).items_center().cursor_pointer()
          .on_click((_e, cx) => {
            folded ? this.folded.delete(s.id) : this.folded.add(s.id);
            cx.notify();
          })
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).text_color(t.dim))
          .child(div().text_size(11).text_color(t.muted).child(s.label))
          .child(div().text_size(11).text_color(t.dim).child(String(items.length))))
      .when(!folded, (el) => el.children(items.map((i) => this.row(t, i))));
  }

  render() {
    const t = theme();
    let body;
    if (this.error) {
      body = div().p(12).text_size(12).text_color(t.blocked).child(this.error);
    } else if (this.data == null) {
      body = div().p(12).text_size(12).text_color(t.dim).child(checking() ? "" : "Loading…");
    } else if (!this.data.delegated.length && !this.data.followups.length) {
      body = div().p(12).text_size(12).text_color(t.dim).child("Nothing from the Factory.");
    } else {
      body = v_flex().pb(8)
        .when(this.prError != null, (el) =>
          el.child(div().px(16).pt(4).text_size(11).text_color(t.blocked).child(`No PR status: ${this.prError}`)))
        .children(SECTIONS.map((s) => this.section(t, s)).filter(Boolean));
    }
    if (narrow()) {
      const n = this.data ? this.data.followups.length : null;
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).items_center().pt(12)
        .when(n != null, (el) => el.child(div().text_size(11).text_color(n ? t.accent : t.dim).child(String(n))));
    }
    return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border)
      .child(this.header(t))
      .child(div().id("scroll").flex_1().overflow_y_scrollbar().child(body));
  }
}
