export type IssueSnapshot = {
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
};

export function parseIssueUrl(input: string): {
  owner: string;
  repo: string;
  number: number;
};

export function fetchIssue(
  input: string,
  options?: { fetchImpl?: typeof fetch; token?: string },
): Promise<IssueSnapshot>;

export function summarizeIssue(issue: IssueSnapshot): string;
