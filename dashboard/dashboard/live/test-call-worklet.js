// Microphone tap for the dashboard test call (live/test-call.ts). Runs on the audio thread and hands each block of
// mono samples, at the context's own rate, to the page, which downsamples it to 16 kHz. It keeps nothing.
class TestCallCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) this.port.postMessage(channel.slice(0));
    return true;
  }
}

registerProcessor("yy-test-call-capture", TestCallCapture);
