export type Lesson = { id: string; title: string; summary: string; content: string; code: string; task: string; duration: string; completed: boolean; course_id?: string; course_title?: string };
export type Course = { id: string; title: string; description: string; level: string; duration: string; progress: number; completed_count: number; lesson_count: number; lessons: Lesson[] };
export type Settings = { speech_rate: number; voice_language: string; auto_speak_answers: boolean; high_contrast: boolean; font_scale: "normal" | "large" | "largest"; haptic_short_ms: number; haptic_long_ms: number; haptic_quick_ms: number; haptic_gap_ms: number };

let token = sessionStorage.getItem("access_token");
let onUnauthorized = () => {};
export const auth = { get: () => token, set: (value: string | null) => { token = value; value ? sessionStorage.setItem("access_token", value) : sessionStorage.removeItem("access_token"); }, onUnauthorized: (handler: () => void) => { onUnauthorized = handler; } };

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) { auth.set(null); onUnauthorized(); throw new Error("Your session ended. Please sign in again."); }
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.detail || `Request failed (${response.status})`); }
  return response as unknown as T;
}
export async function json<T>(path: string, options: RequestInit = {}) { const response = await api<Response>(path, options); return response.json() as Promise<T>; }
export const login = (email: string, password: string) => json<{access_token: string}>("/api/login", { method: "POST", body: JSON.stringify({ email, password }) });
export const register = (email: string, password: string) => json<{access_token: string}>("/api/register", { method: "POST", body: JSON.stringify({ email, password }) });
