import { describe, expect, it } from "vitest";
import { nodeVersionProblem } from "./node-version.js";

describe("nodeVersionProblem", () => {
  it("22.13 より前なら、必要な版といまの版を伝える", () => {
    const problem = nodeVersionProblem("22.12.0");
    expect(problem).toContain("Node.js 22.13 以上");
    expect(problem).toContain("v22.12.0");
  });

  it("22 より前の版も止める", () => {
    expect(nodeVersionProblem("20.18.1")).toContain("v20.18.1");
  });

  it("22.13 以上なら止めない", () => {
    expect(nodeVersionProblem("22.13.0")).toBeUndefined();
    expect(nodeVersionProblem("22.21.1")).toBeUndefined();
  });

  it("23 以上は止めない（止めるのは node:sqlite が読めない下限だけ）", () => {
    expect(nodeVersionProblem("24.11.0")).toBeUndefined();
  });

  it("読めない版の文字列では止めない", () => {
    expect(nodeVersionProblem("unknown")).toBeUndefined();
  });
});
