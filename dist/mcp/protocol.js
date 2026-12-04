const maxBytes = 32 * 1024 * 1024;
export class FrameReader {
    buffer = Buffer.alloc(0);
    push(chunk) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        const frames = [];
        while (this.buffer.length) {
            const nl = this.buffer.indexOf(10);
            if (nl < 0) {
                if (this.buffer.length > maxBytes)
                    throw new Error('Message too large');
                break;
            }
            const first = this.buffer.subarray(0, nl).toString('utf8').trim();
            if (/^Content-Length\s*:/i.test(first)) {
                const end = this.buffer.indexOf('\r\n\r\n'), short = this.buffer.indexOf('\n\n');
                const start = end >= 0 && (short < 0 || end < short) ? end + 4 : short >= 0 ? short + 2 : 0;
                if (!start) {
                    if (this.buffer.length > 8192)
                        throw new Error('Invalid frame header');
                    break;
                }
                const header = this.buffer.subarray(0, start).toString('ascii');
                const lengths = header.split(/\r?\n/).filter((l) => /^Content-Length\s*:/i.test(l));
                const digits = /^Content-Length\s*:\s*(\d+)\s*$/i.exec(lengths[0])?.[1];
                const size = Number(digits);
                if (start > 8192 || lengths.length !== 1 || !Number.isSafeInteger(size) || size > maxBytes)
                    throw new Error('Invalid Content-Length');
                if (this.buffer.length < start + size)
                    break;
                frames.push({ framing: 'length', body: this.buffer.toString('utf8', start, start + size) });
                this.buffer = this.buffer.subarray(start + size);
            }
            else {
                if (nl > maxBytes)
                    throw new Error('Message too large');
                this.buffer = this.buffer.subarray(nl + 1);
                if (first)
                    frames.push({ framing: 'line', body: first });
            }
        }
        return frames;
    }
    end() {
        if (this.buffer.length)
            throw new Error('Truncated JSON-RPC message');
    }
}
export function encodeFrame(value, framing) {
    const json = JSON.stringify(value);
    return framing === 'line' ? json + '\n' : 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json;
}
