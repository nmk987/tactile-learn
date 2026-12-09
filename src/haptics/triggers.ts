import { PatternName } from "./patterns";
export type TriggerName = "lessonsFocus" | "editorFocus" | "runFocus" | "errorFocus" | "runFailure" | "lessonCompletion";

export const triggerPattern: Record<TriggerName, PatternName> = {
	lessonsFocus: "lessonNav",
	editorFocus: "codeEditor",
	runFocus: "runButton",
	errorFocus: "errorSection",
	runFailure: "error",
	lessonCompletion: "lessonComplete",
};

export function errorAnnouncement(stderr: string): string {
	const line = stderr.match(/line\s+(\d+)/i)?.[1] ?? "1";
	const match = [...stderr.matchAll(/(?:^|\n)([A-Za-z_][\w.]*Error|SyntaxError):\s*([^\r\n]+)/g)].at(-1);
	const message = match?.[2]?.trim() ?? stderr.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "The program did not run successfully.";
	return `Error detected on line ${line}. ${message}`;
}
