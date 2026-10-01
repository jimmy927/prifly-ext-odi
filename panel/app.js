// The Undeployed window. `api/status` is the extension's last poll (every
// minute); the page asks again every 15 s while it is visible.

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child !== null && child !== undefined) node.append(child);
  return node;
}

function commitRow(commit) {
  return el(
    "div",
    { class: "row" },
    el("a", { class: "sha", href: commit.url, target: "_blank", rel: "noreferrer" }, commit.short),
    el("span", { class: "subject" }, commit.subject),
    el("span", { class: "muted" }, commit.author),
  );
}

function groupCard(group) {
  const title = group.session === null ? "no session" : group.session.title;
  return el(
    "section",
    { class: "card" },
    el(
      "header",
      {},
      el("h2", {}, title),
      el("span", { class: "muted" }, `${group.commits.length} commits`),
    ),
    ...group.commits.map(commitRow),
  );
}

function prodLine(data) {
  const line = $("prod");
  line.replaceChildren();
  if (data.prodSha === undefined) return;
  line.append("Prod runs ", el("code", {}, data.prodSha));
  if (data.prodSince !== null) line.append(` since ${data.prodSince} CET`);
  line.append(
    " · ",
    el("a", { href: data.compareUrl, target: "_blank", rel: "noreferrer" }, "deploy log"),
  );
}

function draw(data) {
  $("error").hidden = data.error === null;
  $("error").textContent = data.error === null ? "" : `Could not read prod or git: ${data.error}`;
  prodLine(data);
  $("groups").replaceChildren();
  if (data.loading) {
    $("title").textContent = "Undeployed";
    $("note").textContent = "Reading prod and git…";
    $("status").textContent = "Reading…";
    return;
  }
  if (data.prodSha === undefined) {
    $("note").textContent = "";
    $("status").textContent = "";
    return;
  }
  $("title").textContent = `${data.count} undeployed`;
  $("status").textContent = `Read ${data.readAt} CET`;
  $("note").textContent = data.count === 0 ? "Prod is up to date" : "";
  $("groups").append(...data.groups.map(groupCard));
}

async function refresh() {
  try {
    const response = await fetch("api/status");
    if (!response.ok) throw new Error(`The extension answered ${response.status}`);
    draw(await response.json());
  } catch (caught) {
    draw({ loading: false, error: String(caught.message ?? caught) });
  }
}

const LOOK = {
  "--background": "--bg",
  "--foreground": "--fg",
  "--card": "--card",
  "--muted": "--muted",
  "--muted-foreground": "--muted-fg",
  "--border": "--border",
  "--font-sans": "--font",
  "--font-mono": "--mono",
};
addEventListener("message", (event) => {
  if (event.data?.type !== "prifly-look") return;
  document.documentElement.classList.toggle("dark", event.data.dark === true);
  for (const [theirs, ours] of Object.entries(LOOK)) {
    const value = event.data.tokens?.[theirs];
    if (typeof value === "string" && value !== "") {
      document.documentElement.style.setProperty(ours, value);
    }
  }
});

void refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 15_000);
