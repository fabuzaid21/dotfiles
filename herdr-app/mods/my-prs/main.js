// My open PRs in neo-tax, in repos that aren't archived (those PRs can't be closed anyway),
// split by the Linear tickets their title or branch names (FOO-123):
//   props.mode "tracked":   at least one key is a real Linear issue, none delegated to FD Factory.
//   props.mode "untracked": no key resolves to a Linear issue.
// PRs whose ticket is delegated to FD Factory are left to the Factory panel.
// Runs `gh api graphql` (whatever account `gh auth` is logged in as) and reads a Linear
// personal API key from ~/.config/linear/api-key, like the Factory panel.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, readTextFile, props, theme, checking, window, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const ORG = "neo-tax";
const REFRESH_MS = 120000;
const STALE_DAYS = 30;
const TICKETS = /\b([a-z]{2,})-(\d+)\b/gi;
const FACTORY_USER = "644fc5e1-f285-4098-aa4f-ad3b01501217"; // FD Factory app user
const KEY_FILE = "~/.config/linear/api-key";

const MODES = {
  tracked: { title: "Tracked PRs", empty: "No tracked PRs." },
  untracked: { title: "Untracked PRs", empty: "No untracked PRs." },
};

const QUERY = `query {
  search(query: "is:pr is:open author:@me org:${ORG}", type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url isDraft updatedAt headRefName reviewDecision
        repository { name isArchived }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

// Candidate issue keys, uppercased and deduped. Some won't be real issues (e.g. "utf-8").
function keysOf(pr) {
  const keys = new Set();
  for (const text of [pr.title, pr.headRefName]) {
    for (const [, team, n] of text.matchAll(TICKETS)) keys.add(`${team.toUpperCase()}-${Number(n)}`);
  }
  return [...keys];
}

async function linear(key, query, variables) {
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: key },
    body: JSON.stringify({ query, variables }),
  });
  return { ok: res.ok, status: res.status, body: await res.json() };
}

// Map from each key that names a real issue to {identifier, delegate}; identifier is the
// issue's current key. One filter on team key + number covers current keys in one call.
// Keys of issues moved to another team only resolve through issue(id:), which fails on an
// unknown key (and would fail a whole aliased batch), so those go one request each.
async function linearIssues(keys) {
  if (!keys.length) return new Map();
  const path = KEY_FILE.replace("~", home());
  const key = (await readTextFile(path))?.trim();
  if (!key) throw new Error(`No Linear API key in ${path}.`);
  const f = {
    or: keys.map((k) => {
      const [team, n] = k.split("-");
      return { and: [{ team: { key: { eq: team } } }, { number: { eq: Number(n) } }] };
    }),
  };
  const res = await linear(key, `query($f: IssueFilter) { issues(first: 250, filter: $f) { nodes { identifier delegate { id } } } }`, { f });
  if (res.body.errors?.length) throw new Error(res.body.errors.map((e) => e.message).join("; "));
  if (!res.ok) throw new Error(`Linear returned HTTP ${res.status}`);
  const found = new Map(res.body.data.issues.nodes.map((i) => [i.identifier, i]));
  const moved = await Promise.all(keys.filter((k) => !found.has(k)).map(async (k) => {
    const r = await linear(key, `query($id: String!) { issue(id: $id) { identifier delegate { id } } }`, { id: k });
    return [k, r.body.data?.issue];
  }));
  for (const [k, issue] of moved) if (issue) found.set(k, issue);
  return found;
}

// "factory" | "tracked" | "untracked", plus the real ticket keys.
function classify(pr, issues) {
  const found = keysOf(pr).map((k) => issues.get(k)).filter(Boolean);
  const tickets = [...new Set(found.map((i) => i.identifier))];
  if (found.some((i) => i.delegate?.id === FACTORY_USER)) return { kind: "factory", tickets };
  return { kind: tickets.length ? "tracked" : "untracked", tickets };
}
const isStale = (pr) => Date.now() - Date.parse(pr.updatedAt) > STALE_DAYS * 86400000;

const SECTIONS = [
  { id: "active", label: "Open", match: (pr) => !isStale(pr) },
  { id: "stale", label: `Stale (>${STALE_DAYS}d)`, match: isStale },
];

const REVIEW = {
  APPROVED: { label: "approved", color: "done" },
  CHANGES_REQUESTED: { label: "changes requested", color: "blocked" },
  REVIEW_REQUIRED: { label: "needs review", color: "dim" },
};

// The dot: CI state of the head commit.
const CHECKS = {
  SUCCESS: "done",
  FAILURE: "blocked",
  ERROR: "blocked",
  PENDING: "working",
  EXPECTED: "working",
};

function ago(iso) {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default class MyPrs extends View {
  init(_props, cx) {
    const mode = props()?.mode;
    this.mode = MODES[mode] ? mode : "untracked";
    this.prs = null;
    this.error = null;
    this.loading = false;
    this.fetchedAt = null;
    this.folded = new Set(["stale"]);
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
        const res = await exec("gh", ["api", "graphql", "-f", `query=${QUERY}`]);
        if (res.code !== 0) throw new Error(res.stderr.trim() || `gh exited ${res.code}`);
        const body = JSON.parse(res.stdout);
        if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
        const prs = body.data.search.nodes.filter((pr) => pr.number != null && !pr.repository.isArchived);
        const issues = await linearIssues([...new Set(prs.flatMap(keysOf))]);
        this.prs = prs
          .map((pr) => ({ ...pr, ...classify(pr, issues) }))
          .filter((pr) => pr.kind === this.mode)
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        this.error = null;
        this.fetchedAt = Date.now();
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  header(t) {
    const count = this.prs?.filter((pr) => !isStale(pr)).length;
    return h_flex()
      .h(41).px(16).pt(14).pb(5).gap(8).items_center().flex_none()
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child(MODES[this.mode].title))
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

  row(t, pr) {
    const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
    const review = REVIEW[pr.reviewDecision];
    const id = `${pr.repository.name}-${pr.number}`;
    return h_flex()
      .id(`pr-${id}`)
      .mx(6).px(8).py(5).gap(8).rounded(7).items_start().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => exec("open", [pr.url]))
      .child(div().mt(4).w(8).h(8).rounded(4).flex_none().bg(t[CHECKS[checks] ?? "unknown"]))
      .child(
        v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_size(12.5).text_color(pr.isDraft ? t.muted : t.foreground).truncate().child(pr.title))
          .child(
            h_flex().gap(6).text_size(11).text_color(t.dim)
              .child(div().truncate().child(`${pr.repository.name}#${pr.number}`))
              .when(pr.tickets.length > 0, (el) => el.child(div().flex_none().child(pr.tickets.join(" "))))
              .when(pr.isDraft, (el) => el.child(div().child("draft")))
              .when(!pr.isDraft && review != null, (el) => el.child(div().flex_none().text_color(t[review.color]).child(review.label)))
              .child(div().flex_none().child(ago(pr.updatedAt)))));
  }

  section(t, s) {
    const items = this.prs.filter(s.match);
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
      .when(!folded, (el) => el.children(items.map((pr) => this.row(t, pr))));
  }

  render() {
    const t = theme();
    let body;
    if (this.error) {
      body = div().p(12).text_size(12).text_color(t.blocked).child(this.error);
    } else if (this.prs == null) {
      body = div().p(12).text_size(12).text_color(t.dim).child(checking() ? "" : "Loading…");
    } else if (!this.prs.length) {
      body = div().p(12).text_size(12).text_color(t.dim).child(MODES[this.mode].empty);
    } else {
      body = v_flex().pb(8).children(SECTIONS.map((s) => this.section(t, s)).filter(Boolean));
    }
    if (narrow()) {
      const n = this.prs ? this.prs.filter((pr) => !isStale(pr)).length : null;
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).items_center().pt(12)
        .when(n != null, (el) => el.child(div().text_size(11).text_color(n ? t.accent : t.dim).child(String(n))));
    }
    return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border)
      .child(this.header(t))
      .child(div().id("scroll").flex_1().overflow_y_scrollbar().child(body));
  }
}
