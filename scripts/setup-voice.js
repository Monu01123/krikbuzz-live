import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { VOICE_FILES, voiceModelDir } from '../src/voice.js';

const modelUrl = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny.en/resolve/main/';
const folder = voiceModelDir(process.env);
await mkdir(folder, { recursive: true });

for (const file of Object.values(VOICE_FILES)) {
  const target = join(folder, file);
  const existing = await stat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing?.size > 0) continue;
  const staging = target + '.' + randomUUID() + '.part';
  console.log('Downloading ' + file);
  try {
    const response = await fetch(modelUrl + file + '?download=true', { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error('Model download returned HTTP ' + response.status);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(staging, { flags: 'wx' }));
    if ((await stat(staging)).size === 0) throw new Error('Model download was empty.');
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
}

console.log('Local Whisper model is ready at ' + folder);
