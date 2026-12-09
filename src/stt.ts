export interface SttProvider {
  supported: boolean;
  start(onText: (text: string) => void, onError: (message: string) => void): void;
  stop(): void;
}

export class BrowserSttProvider implements SttProvider {
  private recognition: any;
  supported = Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  start(onText: (text: string) => void, onError: (message: string) => void) {
    if (!this.supported) return onError("Voice input is not available in this browser.");
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    this.recognition = new Recognition(); this.recognition.lang = "en-US"; this.recognition.interimResults = false; this.recognition.maxAlternatives = 1;
    this.recognition.onresult = (event: any) => onText(event.results[0][0].transcript.trim());
    this.recognition.onerror = (event: any) => onError(event.error === "not-allowed" ? "Microphone permission was not granted." : `Voice input error: ${event.error}.`);
    this.recognition.start();
  }
  stop() { this.recognition?.stop(); }
}
