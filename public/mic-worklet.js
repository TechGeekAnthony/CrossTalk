// The mic button's recorder: passes the microphone's sound (already at 16 kHz, one channel) to the window in small
// pieces. It runs in the browser's audio thread, so recording never stutters while the page is busy.
class CrosstalkMic extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("crosstalk-mic", CrosstalkMic);
