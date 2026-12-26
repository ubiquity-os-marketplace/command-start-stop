import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { handleTaskLimitChecks } from "../src/handlers/start/helpers/check-assignments";
import { Context } from "../src/types/context";
import { AssignedIssue } from "../src/types/payload";
import { getReviewerLaggedAssignedIssues, isReviewerLagged, ReviewThread } from "../src/utils/reviewer-lag";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2024-12-13T12:00:00Z").getTime();

function createThread(
  comments: { author: string | null; hoursAgo: number }[],
  { resolved = false, outdated = false, resolvedBy = null }: { resolved?: boolean; outdated?: boolean; resolvedBy?: string | null } = {}
): ReviewThread {
  return {
    isResolved: resolved,
    isOutdated: outdated,
    resolvedBy: resolvedBy ? { login: resolvedBy } : null,
    comments: {
      nodes: comments.map((comment) => ({
        author: comment.author ? { login: comment.author } : null,
        createdAt: new Date(NOW - comment.hoursAgo * HOUR).toISOString(),
        updatedAt: new Date(NOW - comment.hoursAgo * HOUR).toISOString(),
      })),
    },
  };
}

function createGraphqlLinkedPrResponse(threads: ReviewThread[], prAuthor = "assignee") {
  return {
    repository: {
      issue: {
        closedByPullRequestsReferences: {
          nodes: [
            {
              number: 42,
              author: { login: prAuthor },
              reviewThreads: { nodes: threads },
            },
          ],
        },
      },
    },
  };
}

function createMockContext(overrides: { assignedIssues?: Record<string, unknown>[]; graphql?: jest.Mock<() => Promise<unknown>> } = {}): Context {
  const octokit = {
    rest: {
      search: { issuesAndPullRequests: jest.fn() },
      issues: { listEvents: jest.fn(), listComments: jest.fn() },
    },
    paginate: jest.fn((endpoint: unknown) =>
      endpoint === octokit.rest.search.issuesAndPullRequests ? Promise.resolve(overrides.assignedIssues ?? []) : Promise.resolve([])
    ),
    graphql: overrides.graphql ?? jest.fn<() => Promise<unknown>>(() => Promise.resolve({})),
  };

  return {
    payload: { issue: { number: 1, html_url: "https://github.com/ubiquity-os/command-start-stop/issues/1" } },
    config: {
      reviewDelayTolerance: undefined,
      assignedIssueScope: "org",
      maxConcurrentTasks: { contributor: 1, collaborator: 2 },
    },
    organizations: ["ubiquity-os"],
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    octokit,
  } as unknown as Context;
}

describe("isReviewerLagged", () => {
  it("returns true when the assignee is the last commenter on all unresolved threads for longer than the timeout", () => {
    const threads = [
      createThread([
        { author: "reviewer", hoursAgo: 72 },
        { author: "assignee", hoursAgo: 25 },
      ]),
      createThread([{ author: "assignee", hoursAgo: 30 }]),
    ];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(true);
  });

  it("returns false when the last comment is more recent than the timeout", () => {
    const threads = [createThread([{ author: "assignee", hoursAgo: 2 }])];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("returns false when the reviewer commented last", () => {
    const threads = [
      createThread([
        { author: "assignee", hoursAgo: 50 },
        { author: "reviewer", hoursAgo: 30 },
      ]),
    ];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("returns false when there are no unresolved threads", () => {
    const threads = [createThread([{ author: "assignee", hoursAgo: 50 }], { resolved: true })];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("returns false if the assignee self-resolved a thread where a reviewer commented last", () => {
    const threads = [
      createThread([{ author: "assignee", hoursAgo: 30 }]),
      createThread(
        [
          { author: "assignee", hoursAgo: 50 },
          { author: "reviewer", hoursAgo: 40 },
        ],
        { resolved: true, resolvedBy: "assignee" }
      ),
    ];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("ignores outdated threads when deciding if the task is blocked", () => {
    const threads = [createThread([{ author: "reviewer", hoursAgo: 100 }], { outdated: true })];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("returns false if any unresolved thread was not commented on last by the assignee", () => {
    const threads = [createThread([{ author: "assignee", hoursAgo: 30 }]), createThread([{ author: "reviewer", hoursAgo: 40 }])];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(false);
  });

  it("returns false for threads without comments or without a valid timeout", () => {
    expect(isReviewerLagged([createThread([])], "assignee", "24 Hours", NOW)).toBe(false);
    expect(isReviewerLagged([createThread([{ author: "assignee", hoursAgo: 30 }])], "assignee", "invalid", NOW)).toBe(false);
  });

  it("matches the assignee login case-insensitively", () => {
    const threads = [createThread([{ author: "Assignee", hoursAgo: 30 }])];
    expect(isReviewerLagged(threads, "assignee", "24 Hours", NOW)).toBe(true);
  });
});

describe("getReviewerLaggedAssignedIssues", () => {
  const assignedIssues: AssignedIssue[] = [
    { title: "lagged", html_url: "https://github.com/ubiquity-os/test-repo/issues/10", number: 10 },
    { title: "not lagged", html_url: "https://github.com/ubiquity-os/test-repo/issues/11", number: 11 },
  ];

  it("partitions assigned issues into reviewer-lagged ones based on linked PR review threads", async () => {
    const graphql = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(createGraphqlLinkedPrResponse([createThread([{ author: "assignee", hoursAgo: 30 }])]))
      .mockResolvedValueOnce(createGraphqlLinkedPrResponse([createThread([{ author: "reviewer", hoursAgo: 2 }])]));
    const context = createMockContext();
    context.octokit = { graphql } as unknown as Context["octokit"];

    const lagged = await getReviewerLaggedAssignedIssues(context, "assignee", assignedIssues);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(lagged).toEqual([assignedIssues[0]]);
  });

  it("fails open when the review threads cannot be fetched", async () => {
    const context = createMockContext({ graphql: jest.fn<() => Promise<unknown>>(() => Promise.reject(new Error("API failure"))) });
    const lagged = await getReviewerLaggedAssignedIssues(context, "assignee", assignedIssues);
    expect(lagged).toEqual([]);
  });

  it("skips issues without a number", async () => {
    const context = createMockContext();
    const lagged = await getReviewerLaggedAssignedIssues(context, "assignee", [
      { title: "no number", html_url: "https://github.com/ubiquity-os/test-repo/issues/12" },
    ]);
    expect(lagged).toEqual([]);
  });
});

describe("handleTaskLimitChecks reviewer-lag bypass", () => {
  const assignedIssues = Array.from({ length: 2 }, (unused, i) => {
    void unused;
    return {
      title: `task-${i}`,
      html_url: `https://github.com/ubiquity-os/test-repo/issues/${10 + i}`,
      number: 10 + i,
      assignee: { login: "assignee" },
    };
  });

  it("bypasses the task limit when all assigned tasks are reviewer-lagged", async () => {
    const graphql = jest.fn<() => Promise<unknown>>(() =>
      Promise.resolve(createGraphqlLinkedPrResponse([createThread([{ author: "assignee", hoursAgo: 30 }])]))
    );
    const context = createMockContext({ assignedIssues, graphql });

    const result = await handleTaskLimitChecks({
      context,
      logger: context.logger,
      sender: "assignee",
      username: "assignee",
      roleAndLimit: { role: "contributor", limit: 1 },
    });

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(result.reviewerLaggedIssues).toEqual(assignedIssues);
    expect(result.isWithinLimit).toBe(true);
  });

  it("does not fetch review threads when the user is within their limit", async () => {
    const graphql = jest.fn<() => Promise<unknown>>(() => Promise.resolve({}));
    const context = createMockContext({ assignedIssues: [], graphql });

    const result = await handleTaskLimitChecks({
      context,
      logger: context.logger,
      sender: "assignee",
      username: "assignee",
      roleAndLimit: { role: "contributor", limit: 1 },
    });

    expect(graphql).not.toHaveBeenCalled();
    expect(result.isWithinLimit).toBe(true);
  });

  it("keeps enforcing the limit when the assigned tasks are not reviewer-lagged", async () => {
    const graphql = jest.fn<() => Promise<unknown>>(() =>
      Promise.resolve(createGraphqlLinkedPrResponse([createThread([{ author: "reviewer", hoursAgo: 2 }])]))
    );
    const context = createMockContext({ assignedIssues, graphql });

    const result = await handleTaskLimitChecks({
      context,
      logger: context.logger,
      sender: "assignee",
      username: "assignee",
      roleAndLimit: { role: "contributor", limit: 1 },
    });

    expect(result.reviewerLaggedIssues).toEqual([]);
    expect(result.isWithinLimit).toBe(false);
  });
});

afterEach(() => {
  jest.clearAllMocks();
});
