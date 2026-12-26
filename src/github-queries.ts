export const QUERY_UNRESOLVED_REVIEW_THREADS_FOR_ISSUE = /* GraphQL */ `
  query unresolvedReviewThreadsForIssue($owner: String!, $repo: String!, $issue_number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $issue_number) {
        closedByPullRequestsReferences(first: 20, includeClosedPrs: false) {
          nodes {
            number
            author {
              login
            }
            reviewThreads(first: 100) {
              nodes {
                isResolved
                isOutdated
                resolvedBy {
                  login
                }
                comments(first: 100) {
                  nodes {
                    author {
                      login
                    }
                    createdAt
                    updatedAt
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const QUERY_OPEN_LINKED_PULL_REQUESTS_FOR_ISSUE = /* GraphQL */ `
  query openLinkedPullRequestsForIssue($owner: String!, $repo: String!, $issue_number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      issue(number: $issue_number) {
        closedByPullRequestsReferences(first: 100, after: $cursor, includeClosedPrs: false) {
          nodes {
            number
            url
            author {
              login
            }
            repository {
              name
              owner {
                login
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;
