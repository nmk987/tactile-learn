import { describe, expect, it } from "vitest";
import { buildPatterns, defaultDurations } from "./patterns";
import { errorAnnouncement, triggerPattern } from "./triggers";

describe("haptic patterns", () => {
  it("builds all named patterns from the configured durations", () => {
    expect(buildPatterns(defaultDurations)).toEqual({ lessonNav: [80], codeEditor: [400], runButton: [80], error: [70, 70, 70], errorSection: [70, 70, 70], lessonComplete: [70, 70, 70, 70, 70] });
    expect(buildPatterns({ short: 90, long: 450, quick: 60, gap: 100 })).toEqual({ lessonNav: [90], codeEditor: [450], runButton: [90], error: [60, 100, 60], errorSection: [60, 100, 60], lessonComplete: [60, 100, 60, 100, 60] });
  });

  it("maps every focus and action trigger to its named pattern", () => {
    expect(triggerPattern).toEqual({ lessonsFocus: "lessonNav", editorFocus: "codeEditor", runFocus: "runButton", errorFocus: "errorSection", runFailure: "error", lessonCompletion: "lessonComplete" });
  });

  it("announces the Python traceback line and error message", () => {
    expect(errorAnnouncement('Traceback (most recent call last):\n  File "student_program.py", line 7, in <module>\nNameError: name \'missing\' is not defined')).toBe("Error detected on line 7. name 'missing' is not defined");
  });
});
