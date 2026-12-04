const maxBytes = 32 * 1024 * 1024;
export class FrameReader {
    chunks = [];
    size = 0;
    headers;
    headerBytes = 0;
    remaining;
    append(part) {
        if (part.length)
            this.chunks.push(part);
        this.size += part.length;
    }
    take() {
        const value = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
        this.chunks = [];
        this.size = 0;
        return value.toString('utf8');
    }
    push(chunk) {
        const frames = [];
        let offset = 0;
        while (offset < chunk.length) {
            if (this.remaining !== undefined) {
                const count = Math.min(this.remaining, chunk.length - offset);
                this.append(chunk.subarray(offset, offset + count));
                this.remaining -= count;
                offset += count;
                if (!this.remaining) {
                    frames.push({ framing: 'length', body: this.take() });
                    this.remaining = undefined;
                }
                continue;
            }
            const nl = chunk.indexOf(10, offset);
            const end = nl < 0 ? chunk.length : nl;
            this.append(chunk.subarray(offset, end));
            if (this.size > maxBytes)
                throw new Error('Message too large');
            if (this.headers && this.headerBytes + this.size > 8192)
                throw new Error('Invalid frame header');
            if (nl < 0)
                break;
            offset = nl + 1;
            const bytes = this.size + 1;
            const line = this.take().trim();
            if (!this.headers && !/^Content-Length\s*:/i.test(line)) {
                if (line)
                    frames.push({ framing: 'line', body: line });
                continue;
            }
            this.headers ??= [];
            this.headerBytes += bytes;
            if (this.headerBytes > 8192)
                throw new Error('Invalid frame header');
            if (line) {
                this.headers.push(line);
                continue;
            }
            const lengths = this.headers.filter((header) => /^Content-Length\s*:/i.test(header));
            const digits = /^Content-Length\s*:\s*(\d+)$/i.exec(lengths[0])?.[1];
            const size = Number(digits);
            if (lengths.length !== 1 || !Number.isSafeInteger(size) || size > maxBytes)
                throw new Error('Invalid Content-Length');
            this.headers = undefined;
            this.headerBytes = 0;
            if (size)
                this.remaining = size;
            else
                frames.push({ framing: 'length', body: '' });
        }
        return frames;
    }
    end() {
        if (this.size || this.headers || this.remaining !== undefined)
            throw new Error('Truncated JSON-RPC message');
    }
}
export function encodeFrame(value, framing) {
    const json = JSON.stringify(value);
    return framing === 'line' ? json + '\n' : 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json;
}
