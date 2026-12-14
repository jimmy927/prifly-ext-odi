/**
 * Start staging on a branch with no pull request: one card asks whether to
 * create it, and creating it is done here with git and gh on the checkout's
 * machine, since the extension API cannot run prifly's own Open PR. Its rules
 * are followed (push the branch, then `gh pr create`), with the push explicit
 * (`HEAD:refs/heads/<branch>`): a plain push from a worktree made off
 * origin/master can push to master. Never forced, never from master, main or a
 * detached HEAD, and never without the reader's yes.
 */

import * as git from "./git";
import type { ExtensionApi } from "./prifly-api";
import { LABEL } from "./staging";
import { failure } from "./staging-gh";

const PUSH_SCRIPT = 'git push "$@"';
const CREATE_SCRIPT = 'gh pr create --repo "$1" --head "$2" --base "$3" --title "$4" --body "$5"';

/** A push runs the repository's hooks: give it longer than a `gh` call. */
const PUSH_TIMEOUT_MS = 10 * 60_000;

export type Plan = {
  repo: string;
  branch: string;
  base: string;
  /** HEAD as the card showed it. */
  sha: string;
  title: string;
  body: string;
  commits: number;
  /** Uncommitted changes, which the PR will not carry. */
  dirty: boolean;
  cwd: string;
  machine: string | null;
};

export type Choice = "create" | "wait" | null;

/** What the PR would hold; null when the branch has no commits of its own beyond the base. */
export async function planPr(
  repo: string,
  branch: string,
  cwd: string,
  machine: string | null,
): Promise<{ plan: Plan | null; base: string }> {
  const base = (await git.defaultBranch(cwd, machine)) ?? "master";
  await git.fetchBranch(cwd, base, machine);
  const commits = await git.messages(cwd, `origin/${base}`, "HEAD", machine);
  const first = commits[0];
  if (first === undefined) return { plan: null, base };
  const body =
    commits.length === 1 ? first.body : commits.map((one) => `- ${one.subject}`).join("\n");
  const plan = {
    repo,
    branch,
    base,
    sha: await git.head(cwd, machine),
    title: first.subject,
    body,
    commits: commits.length,
    dirty: await git.hasUncommitted(cwd, machine),
    cwd,
    machine,
  };
  return { plan, base };
}

function cardText(plan: Plan): string {
  const lines = [
    `Branch: ${plan.branch}`,
    `Base: ${plan.base}`,
    `Title: ${plan.title}`,
    `Commits: ${plan.commits} beyond ${plan.base}`,
    "",
    `The branch is pushed and the PR opened on ${plan.repo}, and CI starts on it. The label "${LABEL}" is added to the PR, and CI deploys the branch to its staging address about 4 min after the image is built; every push rolls out.`,
  ];
  if (plan.dirty) lines.push("", "Uncommitted changes in this checkout will not be in the PR.");
  if (/[+/]/.test(plan.branch)) {
    lines.push("", "ODI's CI cannot build an image for a branch name with + or / (rule BR-1).");
  }
  return lines.join("\n");
}

const WAIT = "wait";

/**
 * The one card. Confirm creates the PR, "Wait for a PR" only queues, Cancel
 * does neither. A prifly without `confirm-alternatives` gets a dialog whose
 * checkbox, off until ticked, is the difference.
 */
export async function askCreate(api: ExtensionApi, sessionId: string, plan: Plan): Promise<Choice> {
  const title = "Create PR and start staging";
  const summary = `There is no PR for ${plan.branch}. Create one and start staging?`;
  const waitDetail = `Queue only: the label is added when a PR for ${plan.branch} is found`;
  if (api.features?.includes("confirm-alternatives") === true && api.confirm !== undefined) {
    const answer = await api.confirm({
      sessionId,
      title,
      summary,
      content: cardText(plan),
      details: [
        `git push origin HEAD:refs/heads/${plan.branch}`,
        `gh pr create --repo ${plan.repo} --head ${plan.branch} --base ${plan.base}`,
        "",
        plan.body,
      ].join("\n"),
      alternatives: [{ id: WAIT, label: "Wait for a PR", detail: waitDetail }],
    });
    if (answer === true) return "create";
    return typeof answer === "object" && answer.alternative === WAIT ? "wait" : null;
  }
  const answer: unknown = await api.dialog({
    sessionId,
    title,
    description: summary,
    text: cardText(plan),
    rows: 12,
    hint: `Unticked: ${waitDetail}. Edits to this text are not used.`,
    confirm: "Start staging",
    checkbox: { label: "Create the pull request now", checked: false },
  });
  if (answer === null) return null;
  // A prifly from before checkboxes answers with the text alone: that is never a yes to create.
  return (answer as { checked?: unknown }).checked === true ? "create" : "wait";
}

/** Push the branch as the card showed it; throws git's message, or that the checkout moved. */
export async function push(plan: Plan): Promise<void> {
  const { cwd, machine, branch, sha } = plan;
  const now = await git.branchName(cwd, machine);
  if (now !== branch || (await git.head(cwd, machine)) !== sha) {
    throw new Error(
      `The checkout moved while the card was open (it showed ${branch} at ${sha.slice(0, 8)}). Nothing was pushed: click Start again.`,
    );
  }
  const track = (await git.upstream(cwd, machine)) === null ? ["-u"] : [];
  const args = [...track, "origin", `HEAD:refs/heads/${branch}`];
  const ran = await git.shell(cwd, PUSH_SCRIPT, args, machine, PUSH_TIMEOUT_MS);
  if (ran.code !== 0) throw new Error(failure(ran));
}

/** `gh pr create`: its exit and words are the caller's, who must say whether the PR may exist. */
export function create(plan: Plan): ReturnType<typeof git.shell> {
  const args = [plan.repo, plan.branch, plan.base, plan.title, plan.body];
  return git.shell(plan.cwd, CREATE_SCRIPT, args, plan.machine);
}
