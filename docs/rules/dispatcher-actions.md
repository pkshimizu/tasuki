# 司令塔の指示と出来事を足すとき

司令塔の指示（`src/dispatcher/dispatcher.ts` の `actionSchema`）や出来事（`src/domain/types.ts` の `EventPayload`）の種類を足したら、次もそろえる。

- 指示
  - `src/monitor/executor.ts` の実行と、`src/monitor/monitor.ts` の `compact`（判断の記録）
  - `describeAction`（ログ）
  - 管理画面
    - `src/admin/dashboard.ts` の `DIRECTIVE_TYPES`
    - `src/admin/types.ts` の `Directive["type"]`
    - `web/src/pages/Activity.tsx` の `DIRECTIVE_TYPES`
    - `web/src/components/Chips.tsx` の `directiveLabel`
    - `web/src/i18n.ts` の `directive`・`outcome`・`directiveTypes`（日本語と英語）
  - `docs/DESIGN.md` の 2.4 の表
- 出来事
  - `describeEvent`（司令塔への入力）
  - `web/src/i18n.ts` の `eventTypes`（日本語と英語）
  - `docs/DESIGN.md` の 2.3 の表

理由: 管理画面の `toDirective` は知らない種類を捨てるので、一覧に足し忘れると、その指示が画面から消える。型の検査では、足し忘れに気づけない（PR #50 で実際に起きた）。
