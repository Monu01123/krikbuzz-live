import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { correctCricketPhrase } from './scorecard-question.js';
import { HttpError } from './store.js';

export const SAMPLE_RATE = 16_000;
export const MAX_VOICE_SECONDS = 12;
export const MAX_VOICE_BYTES = SAMPLE_RATE * MAX_VOICE_SECONDS * 2;
export const VOICE_FILES = {
  encoder: 'tiny.en-encoder.int8.onnx',
  decoder: 'tiny.en-decoder.int8.onnx',
  tokens: 'tiny.en-tokens.txt',
};

export function voiceModelDir(env) {
  return resolve(env.VOICE_MODEL_DIR || './data/voice/whisper-tiny.en');
}

export function createVoice(env) {
  const directory = voiceModelDir(env);
  const paths = Object.fromEntries(Object.entries(VOICE_FILES).map(([name, file]) => [name, join(directory, file)]));
  const enabled = Object.values(paths).every(path => existsSync(path));
  let recognizer;
  let busy = false;

  async function load() {
    const { OfflineRecognizer } = (await import('sherpa-onnx-node')).default;
    return OfflineRecognizer.createAsync({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        whisper: { encoder: paths.encoder, decoder: paths.decoder, task: 'transcribe' },
        tokens: paths.tokens, numThreads: 2, provider: 'cpu',
      },
      decodingMethod: 'greedy_search',
    });
  }

  return {
    enabled, model: 'whisper-tiny.en',
    async transcribe(bytes) {
      if (!enabled) throw new HttpError(503, 'The local speech model is unavailable.');
      if (bytes.length < SAMPLE_RATE / 2 || bytes.length % 2 !== 0 || bytes.length > MAX_VOICE_BYTES) {
        throw new HttpError(400, 'Record a question between a quarter second and 12 seconds.');
      }
      if (busy) throw new HttpError(429, 'The speech model is busy. Try again in a moment.');
      const samples = new Float32Array(bytes.length / 2);
      let peak = 0;
      for (let index = 0; index < samples.length; index++) {
        const sample = bytes.readInt16LE(index * 2) / 32768;
        samples[index] = sample;
        peak = Math.max(peak, Math.abs(sample));
      }
      if (peak < 0.005) throw new HttpError(422, 'No speech was detected. Check your microphone and try again.');

      busy = true;
      try {
        recognizer ??= await load();
        const stream = recognizer.createStream();
        stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
        const { text } = await recognizer.decodeAsync(stream);
        const transcript = text.trim().replace(/\s+/g, ' ');
        if (!/[\p{L}\p{N}]/u.test(transcript)) throw new HttpError(422, 'No question was heard. Try speaking again.');
        if (transcript.length > 240) throw new HttpError(422, 'That question is too long. Try a shorter one.');
        return { transcript, question: correctCricketPhrase(transcript, true) ?? transcript };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        console.warn('Local speech recognition failed:', error.message);
        throw new HttpError(503, 'Voice recognition is temporarily unavailable.');
      } finally {
        busy = false;
      }
    },
  };
}
