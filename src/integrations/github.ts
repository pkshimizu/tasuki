/**
 * GitHub とのやり取り。gh コマンドで PR・Issue・CI・コメントを読み、マージを行う。
 * マージは CI が合格しているときだけ行う（プログラムで必ず守る）。
 */
import {
  type BoardConfig,
  type Config,
  isUnder,
  type Stage,
} from "../config/config.js";
import { commandExec, type Exec, run, CommandError } from "./exec.js";

export type CiStatus = "pass" | "fail" | "pending" | "none";

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  branch: string;
  base: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  headSha: string;
  updatedAt: string;
  ci: CiStatus;
  /** 失敗した CI の名前 */
  failedChecks: string[];
  mergeable: "mergeable" | "conflicting" | "unknown";
  files: string[];
  url: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  updatedAt: string;
  url: string;
}

export interface PrComment {
  /** 種類つきの ID（重複を防ぐキーに使う） */
  id: string;
  author: string;
  body: string;
  /** 行へのコメントのときのファイル */
  path: string | null;
  createdAt: string;
}

export type MergeResult = { merged: true } | { merged: false; reason: string };

/** ボードでの、Issue ごとの列。ボードに無い Issue は入らない。列が空なら null */
export type BoardStatuses = Map<number, string | null>;

/** ボードを読んだ結果。読めなかったときは理由 */
export type BoardRead = BoardStatuses | { error: string };

export type MoveResult = { moved: true } | { moved: false; reason: string };

/** 既定のブランチにあるファイル */
export interface RepoFile {
  text: string;
  /** 中身の印。書き換えるときに、読んだあとに変わっていないことを確かめるのに使う */
  sha: string;
}

/** ファイルを 1 つ書き換える変更の提案 */
export interface FileProposal {
  path: string;
  text: string;
  /** 書き換える前の中身の印。新しく足すファイルなら undefined */
  sha: string | undefined;
  /** 新しく作るブランチ */
  branch: string;
  /** コミットのメッセージ */
  message: string;
  title: string;
  body: string;
}

export interface GitHub {
  defaultBranch(): Promise<string>;
  /** ブランチの先頭のコミット */
  headCommit(branch: string): Promise<string>;
  /** base から head までに変わったファイル */
  changedFiles(base: string, head: string): Promise<string[]>;
  openPullRequests(): Promise<PullRequest[]>;
  pullRequest(number: number): Promise<PullRequest>;
  comments(pr: number): Promise<PrComment[]>;
  openIssues(): Promise<Issue[]>;
  issue(number: number): Promise<Issue>;
  /** CI が合格していればマージする。していなければ理由を返す */
  mergePullRequest(number: number, requireCi: boolean): Promise<MergeResult>;
  /** 既定のブランチにあるファイルを読む。無ければ undefined */
  fileOnDefault(path: string): Promise<RepoFile | undefined>;
  /**
   * 既定のブランチから新しいブランチを作り、ファイルを書き換えるコミットを載せて、PR を作る
   * （人が管理画面で設定を変えたときに使う。エージェントは使わない）。
   */
  proposeFile(proposal: FileProposal): Promise<{ number: number; url: string }>;
  /** ボードから、このリポジトリの Issue ごとの列を読む */
  boardStatuses(board: BoardConfig): Promise<BoardStatuses>;
  /** Issue の列を from から to に変える。いまの列が from でなければ変えずに理由を返す */
  moveBoardIssue(
    board: BoardConfig,
    issue: number,
    from: string,
    to: string,
  ): Promise<MoveResult>;
}

const BOARD_QUERY = `query($owner: String!, $number: Int!, $field: String!, $after: String) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id
        field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } }
        items(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            content { ... on Issue { number repository { nameWithOwner } } }
            fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          }
        }
      }
    }
  }
}`;

const MOVE_MUTATION = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: {projectId: $project, itemId: $item, fieldId: $field, value: {singleSelectOptionId: $option}}) {
    projectV2Item { id }
  }
}`;

/** ボードを読み進める上限（100 件ずつ） */
const BOARD_PAGES = 50;

interface RawBoardPage {
  data?: {
    repositoryOwner: {
      projectV2?: {
        id: string;
        field: {
          id?: string;
          options?: { id: string; name: string }[];
        } | null;
        items: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: ({
            id: string;
            isArchived?: boolean;
            content: {
              number?: number;
              repository?: { nameWithOwner: string };
            } | null;
            fieldValueByName: { name?: string } | null;
          } | null)[];
        };
      } | null;
    } | null;
  };
}

interface BoardItem {
  itemId: string;
  issue: number;
  status: string | null;
}

interface BoardSnapshot {
  projectId: string;
  fieldId: string;
  options: { id: string; name: string }[];
  items: BoardItem[];
}

const PR_FIELDS =
  "number,title,body,author,headRefName,baseRefName,state,isDraft,headRefOid,updatedAt,statusCheckRollup,mergeable,files,url";
const ISSUE_FIELDS = "number,title,body,state,labels,updatedAt,url";

interface RawCheck {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
}

interface RawPr {
  number: number;
  title: string;
  body: string;
  author: { login: string } | null;
  headRefName: string;
  baseRefName: string;
  state: string;
  isDraft: boolean;
  headRefOid: string;
  updatedAt: string;
  statusCheckRollup: RawCheck[] | null;
  mergeable: string;
  files: { path: string }[] | null;
  url: string;
}

interface RawIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: { name: string }[];
  updatedAt: string;
  url: string;
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** CI の結果をまとめる。1 つでも失敗なら fail、実行中があれば pending、無ければ none */
export function summarizeChecks(checks: RawCheck[] | null): {
  ci: CiStatus;
  failedChecks: string[];
} {
  if (!checks || checks.length === 0) return { ci: "none", failedChecks: [] };
  const failed: string[] = [];
  let pending = false;
  for (const c of checks) {
    const name = c.name ?? c.context ?? "(名前なし)";
    if (c.__typename === "StatusContext" || c.state !== undefined) {
      if (c.state === "PENDING" || c.state === "EXPECTED") pending = true;
      else if (c.state !== "SUCCESS") failed.push(name);
    } else if (c.status !== "COMPLETED") {
      pending = true;
    } else if (!PASSED.has(c.conclusion ?? "")) {
      failed.push(name);
    }
  }
  if (failed.length > 0) return { ci: "fail", failedChecks: failed };
  return { ci: pending ? "pending" : "pass", failedChecks: [] };
}

function toPr(raw: RawPr): PullRequest {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body,
    author: raw.author?.login ?? "",
    branch: raw.headRefName,
    base: raw.baseRefName,
    state:
      raw.state === "MERGED"
        ? "merged"
        : raw.state === "CLOSED"
          ? "closed"
          : "open",
    draft: raw.isDraft,
    headSha: raw.headRefOid,
    updatedAt: raw.updatedAt,
    ...summarizeChecks(raw.statusCheckRollup),
    mergeable:
      raw.mergeable === "MERGEABLE"
        ? "mergeable"
        : raw.mergeable === "CONFLICTING"
          ? "conflicting"
          : "unknown",
    files: (raw.files ?? []).map((f) => f.path),
    url: raw.url,
  };
}

function toIssue(raw: RawIssue): Issue {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body,
    state: raw.state === "CLOSED" ? "closed" : "open",
    labels: raw.labels.map((l) => l.name),
    updatedAt: raw.updatedAt,
    url: raw.url,
  };
}

/**
 * PR の工程を、変えたファイルの置き場で決める。
 * 仕様の置き場だけなら仕様、デザインの置き場だけならデザイン、それ以外は実装。
 */
export function stageOf(files: string[], paths: Config["paths"]): Stage {
  if (files.length === 0) return "implementation";
  if (files.every((f) => isUnder(f, paths.specs))) return "spec";
  if (
    files.every(
      (f) => isUnder(f, paths.design) || isUnder(f, paths.design_system),
    )
  ) {
    return "design";
  }
  return "implementation";
}

/** 1 行に 1 つの JSON を読む（gh api --paginate --jq の出力） */
function jsonLines<T>(text: string): T[] {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
}

export class GhGitHub implements GitHub {
  constructor(
    private readonly repo: string,
    private readonly exec: Exec = commandExec("gh"),
  ) {}

  private gh(args: string[]): Promise<string> {
    return run(this.exec, "gh", args);
  }

  private async api<T>(path: string, jq: string): Promise<T[]> {
    return jsonLines<T>(
      await this.gh([
        "api",
        `repos/${this.repo}/${path}`,
        "--paginate",
        "--jq",
        jq,
      ]),
    );
  }

  async defaultBranch(): Promise<string> {
    const out = await this.gh([
      "api",
      `repos/${this.repo}`,
      "--jq",
      ".default_branch",
    ]);
    return out.trim();
  }

  async headCommit(branch: string): Promise<string> {
    const out = await this.gh([
      "api",
      `repos/${this.repo}/commits/${branch}`,
      "--jq",
      ".sha",
    ]);
    return out.trim();
  }

  async changedFiles(base: string, head: string): Promise<string[]> {
    const out = await this.gh([
      "api",
      `repos/${this.repo}/compare/${base}...${head}`,
      "--jq",
      ".files[].filename",
    ]);
    return out.split(/\r?\n/).filter((l) => l.length > 0);
  }

  async openPullRequests(): Promise<PullRequest[]> {
    const out = await this.gh([
      "pr",
      "list",
      "--repo",
      this.repo,
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      PR_FIELDS,
    ]);
    return (JSON.parse(out) as RawPr[])
      .map(toPr)
      .sort((a, b) => a.number - b.number);
  }

  async pullRequest(number: number): Promise<PullRequest> {
    const out = await this.gh([
      "pr",
      "view",
      String(number),
      "--repo",
      this.repo,
      "--json",
      PR_FIELDS,
    ]);
    return toPr(JSON.parse(out) as RawPr);
  }

  async comments(pr: number): Promise<PrComment[]> {
    const n = String(pr);
    const shape = (kind: string, path: string, time: string) =>
      `.[] | {id: ("${kind}:" + (.id | tostring)), author: .user.login, body: (.body // ""), path: ${path}, createdAt: ${time}}`;
    const [general, inline, reviews] = await Promise.all([
      this.api<PrComment>(
        `issues/${n}/comments`,
        shape("comment", "null", ".created_at"),
      ),
      this.api<PrComment>(
        `pulls/${n}/comments`,
        shape("line", ".path", ".created_at"),
      ),
      this.api<PrComment>(
        `pulls/${n}/reviews`,
        shape("review", "null", ".submitted_at"),
      ),
    ]);
    return [...general, ...inline, ...reviews]
      .filter((c) => c.body.trim().length > 0)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async openIssues(): Promise<Issue[]> {
    const out = await this.gh([
      "issue",
      "list",
      "--repo",
      this.repo,
      "--state",
      "open",
      "--limit",
      "200",
      "--json",
      ISSUE_FIELDS,
    ]);
    return (JSON.parse(out) as RawIssue[])
      .map(toIssue)
      .sort((a, b) => a.number - b.number);
  }

  async issue(number: number): Promise<Issue> {
    const out = await this.gh([
      "issue",
      "view",
      String(number),
      "--repo",
      this.repo,
      "--json",
      ISSUE_FIELDS,
    ]);
    return toIssue(JSON.parse(out) as RawIssue);
  }

  async fileOnDefault(path: string): Promise<RepoFile | undefined> {
    const args = [
      "api",
      `repos/${this.repo}/contents/${path}`,
      "--jq",
      "{content, sha}",
    ];
    const result = await this.exec(args);
    if (result.code !== 0) {
      if (/404|Not Found/.test(result.stderr + result.stdout)) return undefined;
      throw new CommandError(`gh ${args.slice(0, 2).join(" ")}`, result);
    }
    const raw = JSON.parse(result.stdout) as { content: string; sha: string };
    return {
      text: Buffer.from(raw.content, "base64").toString("utf8"),
      sha: raw.sha,
    };
  }

  async proposeFile(
    proposal: FileProposal,
  ): Promise<{ number: number; url: string }> {
    const base = await this.defaultBranch();
    const head = await this.headCommit(base);
    const ref = `repos/${this.repo}/git/refs`;
    await this.gh([
      "api",
      ref,
      "-X",
      "POST",
      "-f",
      `ref=refs/heads/${proposal.branch}`,
      "-f",
      `sha=${head}`,
    ]);
    try {
      await run(
        this.exec,
        "gh",
        [
          "api",
          `repos/${this.repo}/contents/${proposal.path}`,
          "-X",
          "PUT",
          "--input",
          "-",
        ],
        {
          input: JSON.stringify({
            message: proposal.message,
            content: Buffer.from(proposal.text, "utf8").toString("base64"),
            sha: proposal.sha,
            branch: proposal.branch,
          }),
        },
      );
    } catch (e) {
      // コミットを載せられなかったら、いま作った空のブランチは残さない
      await this.exec([
        "api",
        `${ref}/heads/${proposal.branch}`,
        "-X",
        "DELETE",
      ]).catch(() => undefined);
      throw e;
    }
    const out = await this.gh([
      "pr",
      "create",
      "--repo",
      this.repo,
      "--head",
      proposal.branch,
      "--base",
      base,
      "--title",
      proposal.title,
      "--body",
      proposal.body,
    ]);
    const url = out.trim().split("\n").at(-1) ?? "";
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
    if (!Number.isInteger(number)) {
      throw new Error(`PR の番号が読めません: ${out.trim()}`);
    }
    return { number, url };
  }

  /** ボードを読む。このリポジトリの Issue だけを返す */
  private async board(board: BoardConfig): Promise<BoardSnapshot> {
    const where = `ボード ${board.owner} の #${String(board.number)}`;
    const items: BoardItem[] = [];
    let after: string | null = null;
    let head: Omit<BoardSnapshot, "items"> | undefined;
    for (let page = 0; page < BOARD_PAGES; page++) {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${BOARD_QUERY}`,
        "-f",
        `owner=${board.owner}`,
        "-F",
        `number=${String(board.number)}`,
        "-f",
        `field=${board.field}`,
      ];
      if (after !== null) args.push("-f", `after=${after}`);
      const raw = JSON.parse(await this.gh(args)) as RawBoardPage;
      const project = raw.data?.repositoryOwner?.projectV2;
      if (!project) {
        throw new Error(
          `${where} が読めません（番号と持ち主、トークンの project の権限を確かめてください）`,
        );
      }
      if (!project.field?.id || !project.field.options) {
        throw new Error(
          `${where} に、単一選択の項目「${board.field}」がありません`,
        );
      }
      head ??= {
        projectId: project.id,
        fieldId: project.field.id,
        options: project.field.options,
      };
      for (const node of project.items.nodes) {
        const number = node?.content?.number;
        if (
          !node ||
          node.isArchived === true ||
          number === undefined ||
          node.content?.repository?.nameWithOwner.toLowerCase() !==
            this.repo.toLowerCase()
        ) {
          continue;
        }
        items.push({
          itemId: node.id,
          issue: number,
          status: node.fieldValueByName?.name ?? null,
        });
      }
      const { hasNextPage, endCursor } = project.items.pageInfo;
      if (!hasNextPage || endCursor === null) return { ...head, items };
      after = endCursor;
    }
    throw new Error(
      `${where} の項目が多すぎます（${String(BOARD_PAGES * 100)} 件まで）`,
    );
  }

  async boardStatuses(board: BoardConfig): Promise<BoardStatuses> {
    const { items, options } = await this.board(board);
    // 列の名前が合わないと、Ready に上げられないまま判断を重ねるので、読めなかったものとして扱う
    const missing = [board.backlog, board.ready].filter(
      (name) => !options.some((o) => o.name === name),
    );
    if (missing.length > 0) {
      throw new Error(
        `ボードの「${board.field}」に、列「${missing.join("」「")}」がありません（ある列: ${options.map((o) => o.name).join("、")}）`,
      );
    }
    return new Map(items.map((i) => [i.issue, i.status]));
  }

  async moveBoardIssue(
    board: BoardConfig,
    issue: number,
    from: string,
    to: string,
  ): Promise<MoveResult> {
    // 変える直前に、今の様子を読み直して確かめる
    const snapshot = await this.board(board);
    const item = snapshot.items.find((i) => i.issue === issue);
    if (!item) {
      return {
        moved: false,
        reason: `Issue #${String(issue)} はボードにありません`,
      };
    }
    if (item.status !== from) {
      return {
        moved: false,
        reason: `Issue #${String(issue)} の列は「${item.status ?? "なし"}」です（「${from}」の Issue だけを変えます）`,
      };
    }
    const option = snapshot.options.find((o) => o.name === to);
    if (!option) {
      return { moved: false, reason: `ボードに「${to}」の列がありません` };
    }
    await this.gh([
      "api",
      "graphql",
      "-f",
      `query=${MOVE_MUTATION}`,
      "-f",
      `project=${snapshot.projectId}`,
      "-f",
      `item=${item.itemId}`,
      "-f",
      `field=${snapshot.fieldId}`,
      "-f",
      `option=${option.id}`,
    ]);
    return { moved: true };
  }

  async mergePullRequest(
    number: number,
    requireCi: boolean,
  ): Promise<MergeResult> {
    // マージの直前に、今の様子を読み直して確かめる
    const pr = await this.pullRequest(number);
    const refuse = mergeProblem(pr, requireCi);
    if (refuse) return { merged: false, reason: refuse };
    const result = await this.exec([
      "pr",
      "merge",
      String(number),
      "--repo",
      this.repo,
      "--squash",
      "--delete-branch",
      "--match-head-commit",
      pr.headSha,
    ]);
    if (result.code !== 0) {
      return {
        merged: false,
        reason: `gh pr merge が失敗しました: ${result.stderr.trim().slice(0, 500)}`,
      };
    }
    return { merged: true };
  }
}

/** マージできない理由。マージしてよければ undefined */
export function mergeProblem(
  pr: PullRequest,
  requireCi: boolean,
): string | undefined {
  if (pr.state !== "open") return "PR が開いていません";
  if (pr.draft) return "PR が下書きです";
  if (pr.mergeable === "conflicting") {
    return `${pr.base} と衝突しています`;
  }
  if (pr.ci === "fail") {
    return `CI が失敗しています（${pr.failedChecks.join("、")}）`;
  }
  if (pr.ci === "pending") return "CI が実行中です";
  if (pr.ci === "none" && requireCi) {
    return "CI の結果がまだありません（CI の無いリポジトリでは merge.require_ci を false にします）";
  }
  return undefined;
}
