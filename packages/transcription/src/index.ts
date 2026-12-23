import { HttpTranscription, type TranscriptionConfig } from './http';
import { MockTranscription } from './mock';
import type { TranscriptionProvider } from './provider';

export { assertAudioLimits, AUDIO_EXTENSIONS, AudioError, DEFAULT_AUDIO_LIMITS, inspectAudio, sniffFormat, voiceActivity, type AudioFormat, type AudioInfo, type AudioLimits, type AudioProblem, type VoiceSpan } from './audio';
export { HttpTranscription, MAX_TURNS, transcriptionConfigFromEnv, type HttpTranscriptionConfig, type TranscriptionConfig } from './http';
export { MockTranscription } from './mock';
export { finishTurns, TranscriptionError, type TranscribeRequest, type Transcription, type TranscriptionFailure, type TranscriptionProvider, type Turn } from './provider';
export { framesMp3, toneWav, type Tone } from './synth';

export const createTranscription = (config: TranscriptionConfig): TranscriptionProvider => (config.provider === 'mock' ? new MockTranscription() : new HttpTranscription(config));
