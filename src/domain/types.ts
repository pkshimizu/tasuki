/**
 * 部品の間で受け渡す値の形。
 */
import { z } from "zod";
import { ROLES, STAGES } from "../config/config.js";

/** エージェントが作業する対象 */
// 構造化出力の JSON Schema で使えるよう、oneOf にならない z.union にする
export const targetSchema = z.union([
  z.strictObject({
    kind: z.literal("requirement"),
    id: z.string().describe("要件の投稿 ID"),
  }),
  z.strictObject({ kind: z.literal("issue"), number: z.number().int() }),
  z.strictObject({ kind: z.literal("pr"), number: z.number().int() }),
  z
    .strictObject({ kind: z.literal("repo") })
    .describe("リポジトリ全体（プランナーなど）"),
]);
export type Target = z.infer<typeof targetSchema>;

/** 対象を見分ける文字列。同じ対象のエージェントを同時に動かさないために使う */
export function targetKey(target: Target): string {
  switch (target.kind) {
    case "requirement":
      return `requirement:${target.id}`;
    case "issue":
      return `issue:${String(target.number)}`;
    case "pr":
      return `pr:${String(target.number)}`;
    case "repo":
      return "repo";
  }
}

/** 対象を人が読む名前にする */
export function targetLabel(target: Target | null): string {
  if (target === null) return "対象なし";
  switch (target.kind) {
    case "requirement":
      return `要件 ${target.id}`;
    case "issue":
      return `Issue #${String(target.number)}`;
    case "pr":
      return `PR #${String(target.number)}`;
    case "repo":
      return "リポジトリ全体";
  }
}

/** 作業エージェントの役（司令塔を除く） */
export const WORKER_ROLES = ROLES.filter((r) => r !== "dispatcher");
export const workerRoleSchema = z.enum([
  "spec-master",
  "planner",
  "designer",
  "programmer",
  "reviewer",
]);
export type WorkerRole = z.infer<typeof workerRoleSchema>;

export const stageSchema = z.enum(STAGES);

/** エージェントの実行の結果 */
export const RUN_STATUSES = [
  "done", // 終えた
  "question", // 人に確かめたい
  "failed", // 進められない
  "error", // 実行そのものが失敗した
  "limit", // 利用上限で終わった
  "interrupted", // Tasuki が止まって途中で終わった
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** 出来事の中身。type ごとに形が決まる */
export type EventPayload =
  | {
      type: "requirement_posted";
      requirementId: string;
      author: string;
      content: string;
    }
  | {
      type: "question_answered";
      threadId: string;
      title: string;
      target: Target | null;
      replies: { author: string; content: string }[];
    }
  | {
      type: "docs_changed";
      stage: "spec" | "design";
      commit: string;
      files: string[];
    }
  | {
      type: "issue_changed";
      number: number;
      title: string;
      change: "opened" | "updated" | "closed" | "reopened";
    }
  | {
      type: "pr_changed";
      number: number;
      title: string;
      change: "opened" | "updated" | "merged" | "closed";
      stage: z.infer<typeof stageSchema>;
      branch: string;
    }
  | { type: "ci_changed"; number: number; status: "pass" | "fail" }
  | {
      type: "pr_comment";
      number: number;
      author: string;
      body: string;
      path: string | null;
    }
  | {
      type: "agent_finished";
      runId: number;
      role: WorkerRole;
      target: Target;
      status: RunStatus;
      summary: string;
      questions: string[];
      pr: number | null;
    }
  | {
      type: "merge_refused";
      number: number;
      reason: string;
    }
  | { type: "limit_recovered" }
  | {
      /**
       * エージェントが動いておらず、待っている出来事も無い。前回の判断のあとに Issue の様子
       * （開いている Issue とボードの列）が変わったか、起動して初めての確認
       */
      type: "idle";
    };

export type EventType = EventPayload["type"];

export interface TasukiEvent {
  id: number;
  /** 重複を防ぐキー */
  key: string;
  payload: EventPayload;
  createdAt: string;
}
