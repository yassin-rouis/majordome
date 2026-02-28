/**
 * mic-processor.js
 * AudioWorklet processor — tourne dans le thread audio dédié (pas le thread principal).
 * Accumule les samples et les envoie par blocs de 2048 pour limiter les allers-retours
 * tout en gardant une faible latence (~128ms à 16kHz).
 */
class MicProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this._buffer = new Float32Array(2048);
        this._offset = 0;
    }

    process(inputs) {
        const input = inputs[0];
        if (!input || !input[0]) return true;

        const channel = input[0]; // mono

        for (let i = 0; i < channel.length; i++) {
            this._buffer[this._offset++] = channel[i];

            if (this._offset >= this._buffer.length) {
                this.port.postMessage(this._buffer.slice(0));
                this._offset = 0;
            }
        }

        return true;
    }
}

registerProcessor('mic-processor', MicProcessor);
