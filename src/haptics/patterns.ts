export type PatternName = "lessonNav" | "codeEditor" | "runButton" | "error" | "errorSection" | "lessonComplete";
export type PatternDurations = { short: number; long: number; quick: number; gap: number };
export const defaultDurations: PatternDurations = { short: 80, long: 400, quick: 70, gap: 70 };
export function buildPatterns(d: PatternDurations): Record<PatternName, number[]> {
  return {
    lessonNav: [d.short],
    codeEditor: [d.long],
    runButton: [d.short],
    error: [d.quick, d.gap, d.quick],
    errorSection: [d.quick, d.gap, d.quick],
    lessonComplete: [d.quick, d.gap, d.quick, d.gap, d.quick],
  };
}
