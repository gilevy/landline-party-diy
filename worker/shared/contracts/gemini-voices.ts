/**
 * Gemini's 30 prebuilt voices, with the one-word style Google gives each. The Live API's native-audio models take
 * any of them ("Native audio output models support any of the voices available for our Text-to-Speech (TTS)
 * models"), set as `generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`. Read from Google's
 * speech-generation page ("Prebuilt voices") and Live API capabilities guide ("Change voice and language") on
 * 2026-12-01. Google does not list a gender or pitch for any voice; the styles below are Google's words.
 *
 * Kept identical in worker/shared/contracts and dashboard/shared/contracts.
 */
export const GEMINI_LIVE_VOICES = [
  { name: "Zephyr", style: "Bright" },
  { name: "Puck", style: "Upbeat" },
  { name: "Charon", style: "Informative" },
  { name: "Kore", style: "Firm" },
  { name: "Fenrir", style: "Excitable" },
  { name: "Leda", style: "Youthful" },
  { name: "Orus", style: "Firm" },
  { name: "Aoede", style: "Breezy" },
  { name: "Callirrhoe", style: "Easy-going" },
  { name: "Autonoe", style: "Bright" },
  { name: "Enceladus", style: "Breathy" },
  { name: "Iapetus", style: "Clear" },
  { name: "Umbriel", style: "Easy-going" },
  { name: "Algieba", style: "Smooth" },
  { name: "Despina", style: "Smooth" },
  { name: "Erinome", style: "Clear" },
  { name: "Algenib", style: "Gravelly" },
  { name: "Rasalgethi", style: "Informative" },
  { name: "Laomedeia", style: "Upbeat" },
  { name: "Achernar", style: "Soft" },
  { name: "Alnilam", style: "Firm" },
  { name: "Schedar", style: "Even" },
  { name: "Gacrux", style: "Mature" },
  { name: "Pulcherrima", style: "Forward" },
  { name: "Achird", style: "Friendly" },
  { name: "Zubenelgenubi", style: "Casual" },
  { name: "Vindemiatrix", style: "Gentle" },
  { name: "Sadachbia", style: "Lively" },
  { name: "Sadaltager", style: "Knowledgeable" },
  { name: "Sulafat", style: "Warm" },
] as const;

export type GeminiLiveVoice = (typeof GEMINI_LIVE_VOICES)[number]["name"];

/**
 * Offered first when auditioning a solemn, more mature female voice: Gacrux ("Mature"), Kore ("Firm"), Sulafat ("Warm").
 * Google gives no pitch, so whether they sound lower is for the listener to judge.
 */
export const GEMINI_LIVE_VOICES_SUGGESTED: readonly GeminiLiveVoice[] = ["Gacrux", "Kore", "Sulafat"];

export function isGeminiLiveVoice(value: unknown): value is GeminiLiveVoice {
  return typeof value === "string" && GEMINI_LIVE_VOICES.some((voice) => voice.name === value);
}
