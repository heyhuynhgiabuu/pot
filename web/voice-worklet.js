// AudioWorkletProcessor for Live Voice mic capture (M8): batches mono Float32 frames off the main thread
// and transfers fixed chunks (512 @ <=24 kHz, 2048 @ >24 kHz) back to web/src/voice-live-audio.ts.
class PotPcmCaptureProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.chunkSize = sampleRate <= 24000 ? 512 : 2048;
		this.buffer = new Float32Array(this.chunkSize);
		this.offset = 0;
	}

	process(inputs) {
		const channel = inputs[0]?.[0];
		if (!channel || channel.length === 0) return true;
		let read = 0;
		while (read < channel.length) {
			const take = Math.min(this.chunkSize - this.offset, channel.length - read);
			this.buffer.set(channel.subarray(read, read + take), this.offset);
			this.offset += take;
			read += take;
			if (this.offset === this.chunkSize) {
				const out = this.buffer;
				this.port.postMessage(out, [out.buffer]);
				this.buffer = new Float32Array(this.chunkSize);
				this.offset = 0;
			}
		}
		return true;
	}
}

registerProcessor("pot-pcm-capture", PotPcmCaptureProcessor);
