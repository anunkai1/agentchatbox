/** Opt-in synthesis-alignment protocol; ordinary chat TTS never negotiates these frames. */
export const KOKORO_ALIGNMENT = "kokoro-pred-dur-v1";
export const ZONOS3_ALIGNMENT = "zonos3-probe-v1";
export const ZONOS3_SAMPLE_RATE = 44_100;

export interface AlignedWord {
	text: string;
	whitespace: string;
	startSample: number;
	endSample: number;
}

export interface Zonos3Alignment {
	alignment: typeof ZONOS3_ALIGNMENT;
	sampleRate: typeof ZONOS3_SAMPLE_RATE;
	submittedText: string;
	text: string;
	startSample: number;
	endSample: number;
	words: AlignedWord[];
	alignmentComplete: boolean;
	unalignedTokens: string[];
}
