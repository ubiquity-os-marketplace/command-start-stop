import ms from "ms";
import { QUERY_UNRESOLVED_REVIEW_THREADS_FOR_ISSUE } from "../github-queries";
import { Context } from "../types/context";
import { AssignedIssue } from "../types/payload";
import { getOwnerRepoFromHtmlUrl } from "./issue";

/**
 * How long the assignee must have been the last commenter on all unresolved review threads
 * before a task is considered 'reviewer-lagged' and exempt from the task limit.
 */
export const REVIEWER_LAG_TIMEOUT = "24 Hours";

export interface ReviewThreadComment {
  author: { login: string } | null;
  createdAt?: string | null;
  updatedAt: string | null;
}

export interface ReviewThread {
  isResolved: boolean;
  isOutdated: boolean;
  resolvedBy?: { login: string } | null;
  comments: { nodes: (ReviewThreadComment | null)[] };
}

export interface LinkedPullRequestReviewThreads {
  number: number;
  author?: { login: string } | null;
  reviewThreads?: { nodes: (ReviewThread | null)[] } | null;
}

export interface ReviewThreadsForIssueResponse {
  repository: {
    issue: {
      closedByPullRequestsReferences?: {
        nodes: (LinkedPullRequestReviewThreads | null)[];
      } | null;
    } | null;
  } | null;
}

function getCommentTimestamp(comment: ReviewThreadComment): number {
  const raw = comment.updatedAt ?? comment.createdAt;
  const timestamp = raw ? new Date(raw).getTime() : 0;
  return isNaN(timestamp) ? 0 : timestamp;
}

function getValidComments(thread: ReviewThread): ReviewThreadComment[] {
  return (thread.comments?.nodes ?? []).filter((comment): comment is ReviewThreadComment => !!comment);
}

function getLatestComment(comments: ReviewThreadComment[]): ReviewThreadComment {
  return comments.reduce((latest, comment) => (getCommentTimestamp(comment) > getCommentTimestamp(latest) ? comment : latest));
}

function isSelfResolvedWithoutReviewerFollowUp(thread: ReviewThread, usernameLower: string): boolean {
  if (!thread.isResolved || thread.isOutdated) {
    return false;
  }
  const resolver = thread.resolvedBy?.login?.toLowerCase();
  if (!resolver || resolver !== usernameLower) {
    return false;
  }
  const comments = getValidComments(thread);
  if (!comments.length) {
    return true;
  }
  const lastAuthor = getLatestComment(comments).author?.login?.toLowerCase();
  // If the assignee self-resolved a thread where a reviewer had the last word (or never followed up after assignee),
  // refuse to grant a reviewer-lag bypass to prevent gaming the task limit by resolving unaddressed feedback.
  const hasReviewerComment = comments.some((comment) => {
    const login = comment.author?.login?.toLowerCase();
    return !!login && login !== usernameLower;
  });
  return hasReviewerComment && lastAuthor !== usernameLower;
}

/**
 * Determines whether a task is 'reviewer-lagged':
 * - No review thread was prematurely self-resolved by the assignee while a reviewer still had the last word.
 * - There is at least one active unresolved review thread, and on every unresolved thread the assignee is
 *   the last commenter and has been waiting longer than the configured timeout (default: 24 hours).
 */
export function isReviewerLagged(threads: ReviewThread[], username: string, timeout: string, now: number): boolean {
  const timeoutMs = ms(timeout);
  if (!timeoutMs || timeoutMs <= 0 || isNaN(timeoutMs)) {
    return false;
  }

  const usernameLower = username.toLowerCase();
  const validThreads = threads.filter((thread): thread is ReviewThread => !!thread);

  if (validThreads.some((thread) => isSelfResolvedWithoutReviewerFollowUp(thread, usernameLower))) {
    return false;
  }

  const unresolved = validThreads.filter((thread) => !thread.isResolved && !thread.isOutdated);

  // Nothing pending review means there is nothing to be 'reviewer-lagged' on
  if (!unresolved.length) {
    return false;
  }

  return unresolved.every((thread) => {
    const comments = getValidComments(thread);
    if (!comments.length) {
      return false;
    }

    const lastComment = getLatestComment(comments);
    const lastCommentAuthor = lastComment.author?.login;
    if (!lastCommentAuthor || lastCommentAuthor.toLowerCase() !== usernameLower) {
      return false;
    }

    return now - getCommentTimestamp(lastComment) >= timeoutMs;
  });
}

/**
 * Fetches review threads from open linked Pull Requests for an issue and determines if the task is reviewer-lagged.
 * Fails open (returns false) if the thread data cannot be retrieved.
 */
export async function isIssueReviewerLagged(
  context: Context,
  { owner, repo, issueNumber }: { owner: string; repo: string; issueNumber: number },
  username: string
): Promise<boolean> {
  try {
    const data = await context.octokit.graphql<ReviewThreadsForIssueResponse>(QUERY_UNRESOLVED_REVIEW_THREADS_FOR_ISSUE, {
      owner,
      repo,
      issue_number: issueNumber,
    });

    const linkedPrs = (data?.repository?.issue?.closedByPullRequestsReferences?.nodes ?? []).filter((pr): pr is LinkedPullRequestReviewThreads => !!pr);
    if (!linkedPrs.length) {
      return false;
    }

    const usernameLower = username.toLowerCase();
    const assigneePrs = linkedPrs.filter((pr) => pr.author?.login?.toLowerCase() === usernameLower);
    const candidatePrs = assigneePrs.length > 0 ? assigneePrs : linkedPrs;

    const threads = candidatePrs.flatMap((pr) => (pr.reviewThreads?.nodes ?? []).filter((thread): thread is ReviewThread => !!thread));
    return isReviewerLagged(threads, username, REVIEWER_LAG_TIMEOUT, Date.now());
  } catch (err) {
    context.logger.debug("Could not fetch review threads for reviewer-lag check", { owner, repo, issueNumber, err });
    return false;
  }
}

/**
 * Partitions the user's assigned issues into reviewer-lagged ones (waiting on reviewers for longer
 * than the timeout) and the rest. Used to bypass the task limit for tasks the user can no longer advance.
 */
export async function getReviewerLaggedAssignedIssues(context: Context, username: string, assignedIssues: AssignedIssue[]): Promise<AssignedIssue[]> {
  const reviewerLagged: AssignedIssue[] = [];

  for (const issue of assignedIssues) {
    if (!issue.number) {
      continue;
    }
    try {
      const { owner, repo } = getOwnerRepoFromHtmlUrl(issue.html_url);
      if (await isIssueReviewerLagged(context, { owner, repo, issueNumber: issue.number }, username)) {
        reviewerLagged.push(issue);
      }
    } catch (err) {
      context.logger.debug("Skipping reviewer-lag check for assigned issue", { issue: issue.html_url, err });
    }
  }

  return reviewerLagged;
}
