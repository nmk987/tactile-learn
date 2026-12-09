import { buildPatterns, PatternDurations, PatternName } from "./patterns";

export interface TactileDevice {
  send(name: PatternName): void;
  isConnected(): boolean;
}

export class PhoneRelayDevice implements TactileDevice {
  private socket: WebSocket | null = null;
  private durations: PatternDurations;
  private queue: PatternName[] = [];
  private lastSentAt = 0;
  private lastSentName: PatternName | null = null;
  private timer: number | null = null;

  constructor(private readonly onStatus: (message: string) => void, durations: PatternDurations) { this.durations = durations; }
  connect(token: string, durations = this.durations) {
    this.durations = durations;
    if (this.socket) { this.socket.onclose = null; this.socket.close(); }
    this.clearPending();
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    this.socket = new WebSocket(`${scheme}://${location.host}/ws/laptop?token=${encodeURIComponent(token)}`);
    this.socket.onopen = () => { this.sendPatterns(); this.onStatus("Laptop haptic relay connected. Enter the pairing code on the phone."); };
    this.socket.onclose = () => { this.clearPending(); this.onStatus("Laptop haptic relay disconnected."); };
    this.socket.onerror = () => this.onStatus("Laptop haptic relay could not connect.");
  }
  setDurations(durations: PatternDurations) {
    this.durations = durations;
    if (this.isConnected()) this.sendPatterns();
  }
  send(name: PatternName) {
    if (!this.isConnected() || this.queue.includes(name) || (name === this.lastSentName && Date.now() - this.lastSentAt < 150)) return;
    this.queue.push(name);
    this.flushQueue();
  }
  private sendPatterns() {
    this.socket?.send(JSON.stringify({ type: "patterns", patterns: buildPatterns(this.durations) }));
  }
  private flushQueue() {
    if (this.timer !== null || !this.isConnected() || this.queue.length === 0) return;
    const delay = Math.max(0, 150 - (Date.now() - this.lastSentAt));
    if (delay > 0) {
      this.timer = window.setTimeout(() => { this.timer = null; this.flushQueue(); }, delay);
      return;
    }
    const name = this.queue.shift()!;
    this.socket!.send(JSON.stringify({ type: "haptic", name }));
    this.lastSentAt = Date.now();
    this.lastSentName = name;
    this.flushQueue();
  }
  isConnected() { return this.socket?.readyState === WebSocket.OPEN; }
  close() { this.clearPending(); this.socket?.close(); }
  private clearPending() { if (this.timer !== null) window.clearTimeout(this.timer); this.timer = null; this.queue = []; }
}
