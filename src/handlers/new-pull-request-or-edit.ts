import { Repository } from "@octokit/graphql-schema";
import { Context } from "../types/context";
import { HttpStatusCode, Result } from "../types/result-types";
import { QUERY_CLOSING_ISSUE_REFERENCES } from "../utils/get-closing-issue-references";
import { getUserRoleAndTaskLimit } from "../utils/get-user-task-limit-and-role";
import { closePullRequest, getOwnerRepoFromHtmlUrl } from "../utils/issue";
import { createRepoOctokit } from "./start/api/helpers/octokit";
import { ERROR_MESSAGES } from "./start/helpers/error-messages";
import { startTask } from "./start-task";

type LinkedIssues = NonNullable<NonNullable<NonNullable<Repository["pullRequest"]>["closingIssuesReferences"]>["nodes"]>;
type LinkedIssue = NonNullable<LinkedIssues[number]>;

function formatMessage(template: string, username: string) {
  return template.replace("{{user}}", username);
}

const RECEIPT_MARKER = "command-start-stop:pr-ownership-receipt:v1";
const UOS_BOT_LOGIN = "ubiquity-os[bot]";

type OwnershipReceipt = {
  event: string;
  action: string | null;
  pullRequest: number;
  headRef: string | null;
  headSha: string | null;
  baseRef: string | null;
  baseSha: string | null;
  author: string;
  decision: "leave-open";
  reason: "assigned-author" | "non-contributor";
  linkedIssues: number[];
  updatedAt: string | null;
};

function sanitize(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.replace(/[`\r\n<>]/g, "").slice(0, 200) || null;
}

function receiptTime(receipt: OwnershipReceipt): number {
  const parsed = receipt.updatedAt ? Date.parse(receipt.updatedAt) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseReceipt(body: string | null | undefined): OwnershipReceipt | null {
  if (!body) return null;
  const match = body.match(new RegExp(`<!-- ${RECEIPT_MARKER} (\\{.*?\\}) -->`, "s"));
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as OwnershipReceipt;
    return parsed.decision === "leave-open" && typeof parsed.pullRequest === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function buildReceiptBody(receipt: OwnershipReceipt): string {
  const actionSuffix = receipt.action ? " (" + receipt.action + ")" : "";
  const headShaSuffix = receipt.headSha ? " (" + receipt.headSha.slice(0, 12) + ")" : "";
  const baseShaSuffix = receipt.baseSha ? " (" + receipt.baseSha.slice(0, 12) + ")" : "";
  const reasonText = receipt.reason === "assigned-author" ? "linked issue already assigned to the author" : "author is not a contributor";
  const lines = [
    "Pull-request ownership check completed: leaving this pull request open.",
    "",
    `- Event: \`${receipt.event}\`${actionSuffix}`,
    `- Pull request: #${receipt.pullRequest} by @${receipt.author}`,
    `- Head: \`${receipt.headRef ?? "unknown"}\`${headShaSuffix}`,
    `- Base: \`${receipt.baseRef ?? "unknown"}\`${baseShaSuffix}`,
    `- Decision: leave open (${reasonText})`,
  ];
  if (receipt.linkedIssues.length > 0) {
    lines.push(`- Linked issues: ${receipt.linkedIssues.map((number) => "#" + number).join(", ")}`);
  }
  if (receipt.updatedAt) {
    lines.push(`- Pull request updated at: ${receipt.updatedAt}`);
  }
  lines.push("", `<!-- ${RECEIPT_MARKER} ${JSON.stringify(receipt)} -->`);
  return lines.join("\n");
}

function isClosedIssue(issue: LinkedIssue) {
  return String(issue.state).toUpperCase() === "CLOSED";
}

function getAssigneeLogins(issue: LinkedIssue) {
  return issue.assignees.nodes?.flatMap((assignee) => (assignee?.login ? [assignee.login.toLowerCase()] : [])) ?? [];
}

export async function newPullRequestOrEdit(context: Context<"pull_request.opened" | "pull_request.edited">): Promise<Result> {
  const { payload } = context;
  const { pull_request } = payload;

  if (!pull_request.user) {
    context.logger.debug("Pull request has no user associated, skipping.");
    return { status: HttpStatusCode.NOT_MODIFIED };
  }

  async function commentOnTriggeredPullRequest(body: string) {
    try {
      const warningCommentBody = context.logger.warn(body);
      const commentBody = context.commentHandler.createCommentBody(context, warningCommentBody);
      await context.octokit.rest.issues.createComment({
        owner: payload.repository.owner.login,
        repo: payload.repository.name,
        issue_number: pull_request.number,
        body: commentBody,
      });
    } catch (err) {
      context.logger.warn("Failed to comment on triggering pull request.", {
        err,
        pullRequestNumber: pull_request.number,
      });
    }
  }

  async function closeTriggeredPullRequest() {
    try {
      await closePullRequest(context, { number: pull_request.number });
    } catch (err) {
      context.logger.warn("Failed to close triggering pull request.", {
        err,
        pullRequestNumber: pull_request.number,
      });
    }
  }

  async function commentAndCloseTriggeredPullRequest(body: string) {
    await commentOnTriggeredPullRequest(body);
    await closeTriggeredPullRequest();
    return {
      status: HttpStatusCode.BAD_REQUEST,
      content: body,
    };
  }

  async function emitOwnershipReceipt(reason: OwnershipReceipt["reason"], linkedIssues: number[]) {
    try {
      const receipt: OwnershipReceipt = {
        event: context.eventName,
        action: sanitize((payload as { action?: string }).action),
        pullRequest: pull_request.number,
        headRef: sanitize(pull_request.head?.ref),
        headSha: sanitize(pull_request.head?.sha),
        baseRef: sanitize(pull_request.base?.ref),
        baseSha: sanitize(pull_request.base?.sha),
        author: sanitize(pull_request.user?.login) ?? "unknown",
        decision: "leave-open",
        reason,
        linkedIssues,
        updatedAt: sanitize(pull_request.updated_at),
      };
      const owner = payload.repository.owner.login;
      const repo = payload.repository.name;
      const { data: comments } = await context.octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: pull_request.number,
        per_page: 100,
      });
      const existing = comments
        .filter((comment) => comment.user?.login?.toLowerCase() === UOS_BOT_LOGIN)
        .map((comment) => ({ id: comment.id, receipt: parseReceipt(comment.body) }))
        .filter((entry): entry is { id: number; receipt: OwnershipReceipt } => entry.receipt?.pullRequest === pull_request.number)
        .sort((a, b) => receiptTime(b.receipt) - receiptTime(a.receipt))[0];

      if (existing) {
        if (receiptTime(existing.receipt) >= receiptTime(receipt)) {
          context.logger.debug("Ownership receipt already covers this or a newer snapshot, skipping.", {
            pullRequestNumber: pull_request.number,
          });
          return;
        }
        await context.octokit.rest.issues.updateComment({
          owner,
          repo,
          comment_id: existing.id,
          body: buildReceiptBody(receipt),
        });
        return;
      }

      await context.octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: pull_request.number,
        body: buildReceiptBody(receipt),
      });
    } catch (err) {
      context.logger.warn("Failed to emit pull-request ownership receipt; decision unchanged.", {
        err,
        pullRequestNumber: pull_request.number,
      });
    }
  }

  const sourceRepoOctokit = await createRepoOctokit(context.env, payload.repository.owner.login, payload.repository.name);
  const { role } = await getUserRoleAndTaskLimit(
    {
      ...context,
      installOctokit: sourceRepoOctokit,
    },
    pull_request.user.login
  );

  const { owner, repo } = getOwnerRepoFromHtmlUrl(pull_request.html_url);
  const linkedIssues = await context.octokit.graphql.paginate<{ repository: Repository }>(QUERY_CLOSING_ISSUE_REFERENCES, {
    owner,
    repo,
    issue_number: pull_request.number,
  });

  const issues = (linkedIssues.repository.pullRequest?.closingIssuesReferences?.nodes ?? []).filter((issue): issue is LinkedIssue => Boolean(issue));
  const openIssues = issues.filter((issue) => !isClosedIssue(issue));
  const openUnassignedIssues = openIssues.filter((issue) => getAssigneeLogins(issue).length === 0);
  const openIssuesAssignedToAuthor = openIssues.filter((issue) => getAssigneeLogins(issue).includes(pull_request.user.login.toLowerCase()));
  const openIssuesAssignedToOtherUsers = openIssues.filter((issue) => {
    const assignees = getAssigneeLogins(issue);
    return assignees.length > 0 && !assignees.includes(pull_request.user.login.toLowerCase());
  });

  const eligibleIssue = openUnassignedIssues[0];
  if (!eligibleIssue) {
    if (openIssuesAssignedToAuthor.length > 0) {
      context.logger.debug("Pull request is linked to an open issue already assigned to the author, leaving it open.", {
        pullRequestNumber: pull_request.number,
      });
      await emitOwnershipReceipt(
        "assigned-author",
        openIssuesAssignedToAuthor.map((issue) => issue.number)
      );
      return { status: HttpStatusCode.NOT_MODIFIED };
    }

    if (role !== "contributor") {
      context.logger.debug("Non-contributor pull request has no eligible linked issue, leaving it open.", {
        pullRequestNumber: pull_request.number,
        role,
      });
      await emitOwnershipReceipt(
        "non-contributor",
        openIssues.map((issue) => issue.number)
      );
      return { status: HttpStatusCode.NOT_MODIFIED };
    }

    if (openIssuesAssignedToOtherUsers.length > 0) {
      return commentAndCloseTriggeredPullRequest(formatMessage(ERROR_MESSAGES.PULL_REQUEST_LINKED_TO_OTHER_ASSIGNEE, pull_request.user.login));
    }

    return commentAndCloseTriggeredPullRequest(formatMessage(ERROR_MESSAGES.INVALID_PULL_REQUEST_LINK, pull_request.user.login));
  }

  const repoOctokit = await createRepoOctokit(context.env, eligibleIssue.repository.owner.login, eligibleIssue.repository.name);

  const linkedIssue = (
    await repoOctokit.rest.issues.get({
      owner: eligibleIssue.repository.owner.login,
      repo: eligibleIssue.repository.name,
      issue_number: eligibleIssue.number,
    })
  ).data as Context<"issue_comment.created">["payload"]["issue"];

  const repository = (
    await repoOctokit.rest.repos.get({
      owner: eligibleIssue.repository.owner.login,
      repo: eligibleIssue.repository.name,
    })
  ).data as Context<"issue_comment.created">["payload"]["repository"];
  let organization: Context<"issue_comment.created">["payload"]["organization"] | undefined = undefined;
  if (repository.owner.type === "Organization") {
    organization = (
      await repoOctokit.rest.orgs.get({
        org: eligibleIssue.repository.owner.login,
      })
    ).data;
  }

  const newContext = {
    ...context,
    eventName: "issue_comment.created" as const,
    octokit: repoOctokit,
    payload: {
      ...(context.payload as unknown as Context<"issue_comment.created">["payload"]),
      issue: linkedIssue,
      repository,
      organization,
      sender: pull_request.user,
    },
  } satisfies Context<"issue_comment.created">;

  try {
    const result = await startTask(newContext);
    if (result.status !== HttpStatusCode.OK) {
      await closeTriggeredPullRequest();
    }
    return result;
  } catch (error) {
    await closeTriggeredPullRequest();
    throw error;
  }
}
