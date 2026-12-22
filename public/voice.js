const SAMPLE_RATE = 16_000;
const MAX_SECONDS = 12;

async function encodePcm(parts, mimeType) {
  if (!parts.length) throw new Error('No audio was recorded. Try speaking again.');
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    const recorded = new Blob(parts, { type: mimeType });
    const decoded = await context.decodeAudioData(await recorded.arrayBuffer());
    const samples = decoded.getChannelData(0).subarray(0, SAMPLE_RATE * MAX_SECONDS);
    const bytes = new ArrayBuffer(samples.length * 2);
    const pcm = new DataView(bytes);
    for (let index = 0; index < samples.length; index++) {
      const value = Math.max(-1, Math.min(1, samples[index]));
      pcm.setInt16(index * 2, value * (value < 0 ? 32768 : 32767), true);
    }
    return bytes;
  } finally {
    await context.close();
  }
}

export function bindVoiceAsk({ button, status, transcribe, onQuestion }) {
  const supported = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.AudioContext);
  const unsupported = 'Microphone access is unavailable here. Open the match in Chrome or Edge, or type your question.';
  const unavailable = 'The local speech model is unavailable. You can still type your question.';
  let voiceEnabled;
  let recorder = null;

  function showStatus(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  if (!supported) showStatus(unsupported, true);

  button.addEventListener('click', async () => {
    if (!supported) {
      showStatus(unsupported, true);
      return;
    }
    if (voiceEnabled === false) {
      showStatus(unavailable, true);
      return;
    }
    if (recorder) {
      button.disabled = true;
      if (recorder.state === 'recording') recorder.stop();
      return;
    }
    if (!navigator.onLine) {
      showStatus('Reconnect to ask by voice.', true);
      return;
    }

    button.disabled = true;
    showStatus('Starting the microphone…');
    let microphone;
    let limit;
    try {
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, autoGainControl: true, noiseSuppression: true, echoCancellation: true },
      });
      recorder = new MediaRecorder(microphone);
      const parts = [];
      const finished = new Promise((resolve, reject) => {
        recorder.addEventListener('dataavailable', event => {
          if (event.data.size) parts.push(event.data);
        });
        recorder.addEventListener('stop', resolve, { once: true });
        recorder.addEventListener('error', event => reject(event.error), { once: true });
      });
      recorder.addEventListener('start', () => {
        limit = setTimeout(() => {
          if (recorder.state === 'recording') recorder.stop();
        }, MAX_SECONDS * 1000);
        button.dataset.recording = 'true';
        button.textContent = 'Stop recording';
        button.disabled = false;
        showStatus('Listening. Ask a short question in English.');
      }, { once: true });
      recorder.start();

      await finished;
      clearTimeout(limit);
      for (const track of microphone.getTracks()) track.stop();
      button.disabled = true;
      button.dataset.recording = 'false';
      button.textContent = 'Ask by voice';
      showStatus('Transcribing on this device…');
      const { transcript, question } = await transcribe(await encodePcm(parts, recorder.mimeType));
      showStatus(transcript === question ? 'Heard “' + transcript + '”'
        : 'Heard “' + transcript + '”. Asking “' + question + '”');
      onQuestion(question);
    } catch (error) {
      showStatus(error.name === 'NotAllowedError' ? 'Allow microphone access for this site in Chrome or Edge. You can also type your question.'
        : error.name === 'NotFoundError' ? 'Connect a microphone to ask by voice.'
          : error.message || 'Voice recording failed. Try again.', true);
    } finally {
      clearTimeout(limit);
      for (const track of microphone?.getTracks() ?? []) track.stop();
      recorder = null;
      button.dataset.recording = 'false';
      button.textContent = 'Ask by voice';
      button.disabled = false;
    }
  });

  return enabled => {
    if (typeof enabled !== 'boolean') return;
    voiceEnabled = enabled;
    if (!supported) return;
    if (!enabled) showStatus(unavailable, true);
    else if (status.textContent === unavailable) showStatus('');
  };
}
