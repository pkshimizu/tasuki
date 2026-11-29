/**
 * ボード（GitHub Projects）を使う設定での、監視スレッドの動き。
 * 待っている出来事が無いときに判断を頼むこと、Backlog から Ready に上げること。
 */
import { describe, expect, it } from "vitest";
import { harness, newEvents, ok, output } from "../testing/fakes.js";
import { testConfig } from "../testing/fixtures.js";
import { issueState } from "./monitor.js";

const BOARD = `
board:
  owner: octocat
  number: 17
`;

const wait = () => ok({ reasoning: "待つ", actions: [] });

describe("待っている出来事が無いときの判断", () => {
  it("ボードを使わない設定では、出来事が無ければ司令塔を呼ばない", async () => {
    const { monitor, agents, github } = harness();
    github.addIssue("前からの Issue");
    await monitor.tick("main");
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(0);
  });

  it("起動して初めての確認で、前からある Issue を司令塔に見せる", async () => {
    const { monitor, agents, github } = harness(BOARD);
    const issue = github.addIssue("前からの Issue");
    github.board.set(issue.number, "Backlog");
    agents.dispatcher = wait;
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(1);
    const prompt = agents.runs[0]!.prompt;
    expect(newEvents(prompt)).toContain("ほかに待っている出来事も無い");
    expect(prompt).toContain(
      `#${String(issue.number)} 前からの Issue（ボード: Backlog）`,
    );
  });

  it("様子が変わらなければ、もう一度は頼まない。変われば頼む", async () => {
    const { monitor, agents, github } = harness(BOARD);
    const a = github.addIssue("A");
    github.board.set(a.number, "Backlog");
    agents.dispatcher = wait;
    await monitor.tick("main");
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(1);

    // 人が Ready に動かした（Issue の更新は出ない）
    github.board.set(a.number, "Ready");
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(2);
    expect(newEvents(agents.runs[1]!.prompt)).toContain(
      "ほかに待っている出来事も無い",
    );
  });

  it("Backlog・Ready 以外の列どうしの移動では、頼み直さない", async () => {
    const { monitor, agents, github } = harness(BOARD);
    const a = github.addIssue("A");
    github.board.set(a.number, "In progress");
    agents.dispatcher = wait;
    await monitor.tick("main");
    github.board.set(a.number, "In review");
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(1);
  });

  it("起動し直したら、記録と様子が前と同じでも一度は頼む", async () => {
    const first = harness(BOARD);
    first.github.addIssue("A");
    first.agents.dispatcher = wait;
    await first.monitor.tick("main");
    await first.monitor.tick("main");
    expect(first.agents.count("dispatcher")).toBe(1);

    // 同じ記録・同じ GitHub のまま、監視スレッドを作り直す
    await new Promise((r) => setTimeout(r, 2));
    const second = harness(BOARD, first.store, first.github);
    second.agents.dispatcher = wait;
    await second.monitor.tick("main");
    expect(second.agents.count("dispatcher")).toBe(1);
  });

  it("同時に動かせる数が埋まっているあいだは頼まない", async () => {
    const { monitor, agents, github, executor } = harness(
      `${BOARD}limits:\n  agents: 1\n`,
    );
    const a = github.addIssue("A");
    github.board.set(a.number, "Ready");
    let release: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      release = resolve;
    });
    agents.worker = (() =>
      finished.then(() => ok(output()))) as unknown as typeof agents.worker;
    agents.dispatcher = () =>
      ok({
        reasoning: "着手する",
        actions: [
          {
            type: "run_agent",
            role: "programmer",
            target: { kind: "issue", number: a.number },
            instruction: "実装する",
          },
        ],
      });
    await monitor.tick("main");
    expect(executor.runningCount).toBe(1);

    agents.dispatcher = wait;
    const b = github.addIssue("B");
    github.board.set(b.number, "Backlog");
    await monitor.tick("main"); // Issue の作成の出来事で 1 回
    github.board.set(b.number, "Ready");
    await monitor.tick("main"); // 様子は変わったが、空きが無い
    expect(agents.count("dispatcher")).toBe(2);

    release();
    await executor.idle();
  });

  it("ボードが読めないあいだは頼まず、ほかの出来事の判断には理由を添える", async () => {
    const { monitor, agents, github, chat, logs } = harness(BOARD);
    github.addIssue("A");
    github.boardFails = true;
    agents.dispatcher = wait;
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(0);
    expect(logs.join("\n")).toContain("ボードの確認に失敗しました");

    chat.postRequirement("検索がほしい");
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(1);
    expect(agents.runs[0]!.prompt).toContain(
      "ボード: 読めなかった（ボードが読めません）",
    );
  });

  it("ボードが読めるようになったら、頼み直す", async () => {
    const { monitor, agents, github } = harness(BOARD);
    github.addIssue("A");
    github.boardFails = true;
    agents.dispatcher = wait;
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(0);
    github.boardFails = false;
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(1);
  });

  it("ボードに無い Issue と、列が空の Issue を見分けて渡す", async () => {
    const { monitor, agents, github } = harness(BOARD);
    const a = github.addIssue("A");
    github.addIssue("B");
    github.board.set(a.number, null);
    agents.dispatcher = wait;
    await monitor.tick("main");
    const prompt = agents.runs[0]!.prompt;
    expect(prompt).toContain("A（ボード: 列なし）");
    expect(prompt).toContain("B（ボード: ボードに無い）");
  });
});

describe("Ready に上げる指示", () => {
  it("Backlog の Issue を Ready に上げ、上げたことを覚えて次の判断に添える", async () => {
    const { monitor, agents, github, store } = harness(BOARD);
    const a = github.addIssue("A");
    github.board.set(a.number, "Backlog");
    agents.dispatcher = () =>
      ok({
        reasoning: "A は始められる",
        actions: [{ type: "ready_issue", number: a.number }],
      });
    await monitor.tick("main");
    expect(github.moves).toEqual([
      { issue: a.number, from: "Backlog", to: "Ready" },
    ]);
    expect(store.recentDecisions(1)[0]!.actions[0]).toMatchObject({
      type: "ready_issue",
      result: "Ready に上げた",
    });

    // 列が変わったので、次の確認で頼み直す。上げたことが添えられる
    agents.dispatcher = wait;
    await monitor.tick("main");
    expect(agents.count("dispatcher")).toBe(2);
    expect(agents.runs[1]!.prompt).toMatch(
      /ボード: Ready、.* に Tasuki が Ready に上げた/,
    );
  });

  it("Backlog でない Issue は動かさない", async () => {
    const { monitor, agents, github, store } = harness(BOARD);
    const a = github.addIssue("A");
    github.board.set(a.number, "In progress");
    agents.dispatcher = () =>
      ok({
        reasoning: "上げる",
        actions: [{ type: "ready_issue", number: a.number }],
      });
    await monitor.tick("main");
    expect(github.moves).toEqual([]);
    expect(store.recentDecisions(1)[0]!.actions[0]).toMatchObject({
      result: expect.stringContaining("見送り") as string,
    });
  });

  it("ボードを使わない設定では見送る", async () => {
    const { monitor, agents, chat, github, store } = harness();
    await monitor.tick("main");
    const a = github.addIssue("A");
    chat.postRequirement("進めて");
    agents.dispatcher = () =>
      ok({
        reasoning: "上げる",
        actions: [{ type: "ready_issue", number: a.number }],
      });
    await monitor.tick("main");
    expect(store.recentDecisions(1)[0]!.actions[0]).toMatchObject({
      result: "見送り: ボードを使う設定になっていません",
    });
  });
});

describe("issueState", () => {
  const config = testConfig(BOARD);
  const issue = (number: number) => ({
    number,
    title: "",
    body: "",
    state: "open" as const,
    labels: [],
    updatedAt: "",
    url: "",
  });
  const state = (numbers: number[], board: [number, string | null][]) =>
    issueState(
      { issues: numbers.map(issue), pullRequests: [], board: new Map(board) },
      config,
    );

  it("Issue の並びや、閉じた Issue の列に左右されない", () => {
    expect(state([2, 1], [[1, "Backlog"]])).toBe(
      state(
        [1, 2],
        [
          [1, "Backlog"],
          [9, "Ready"],
        ],
      ),
    );
  });

  it("列は Backlog・Ready・それ以外に丸める", () => {
    expect(state([1], [[1, "In progress"]])).toBe(state([1], [[1, "Done"]]));
    expect(state([1], [[1, "In progress"]])).toBe(state([1], []));
    expect(state([1], [[1, "Backlog"]])).not.toBe(state([1], [[1, "Ready"]]));
  });

  it("ボードを使わない設定か、読めなかったときは undefined", () => {
    expect(
      issueState({ issues: [], pullRequests: [], board: null }, testConfig()),
    ).toBeUndefined();
    expect(
      issueState(
        { issues: [], pullRequests: [], board: { error: "x" } },
        config,
      ),
    ).toBeUndefined();
  });
});
