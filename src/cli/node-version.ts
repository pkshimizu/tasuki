/** 記録に使う node:sqlite を、フラグなしで読み込める最初の版（package.json の engines の下限） */
export const MINIMUM_NODE = { major: 22, minor: 13 } as const;

/**
 * Node.js の版が足りなければ、そのことを伝える文を返す。足りていれば undefined。
 * node:sqlite を読み込む前に確かめる（読み込めない版では、何が悪いのか分からないエラーで止まるため）。
 * @param current process.versions.node の形（例: "22.12.0"）
 */
export function nodeVersionProblem(current: string): string | undefined {
  const [major = NaN, minor = NaN] = current.split(".").map(Number);
  const { major: needMajor, minor: needMinor } = MINIMUM_NODE;
  if (Number.isNaN(major) || Number.isNaN(minor)) return undefined;
  if (major > needMajor || (major === needMajor && minor >= needMinor)) {
    return undefined;
  }
  return `Tasuki には Node.js ${String(needMajor)}.${String(needMinor)} 以上（23 未満）が必要です（いまは v${current}）。Node.js を 22 系の最新版に上げてください。`;
}
