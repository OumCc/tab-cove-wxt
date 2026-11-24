/** 同步文档的 UTF-8 JSON 与 gzip 载荷转换，解压时限制读入的字节数。 */
import { toWire } from './document.ts';
import { MAX_DECODED_BYTES } from './types.ts';
import type { RemoteParseResult, SyncDocument } from './types.ts';
import { parseRemoteDocument } from './validation.ts';

/** 序列化文档并生成待上传的 gzip 字节。 */
export async function encodeDocument(document: SyncDocument): Promise<Uint8Array<ArrayBuffer>> {
  const text = JSON.stringify(toWire(document));
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 解压并严格校验 UTF-8 与 JSON，再返回远端信封的解析结果。 */
export async function decodePayload(bytes: Uint8Array): Promise<RemoteParseResult> {
  try {
    const input = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
    const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_DECODED_BYTES) {
          await reader.cancel().catch(() => {});
          return { kind: 'invalid', reason: 'decoded payload exceeds 64 MiB' };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const decoded = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      decoded.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
    return parseRemoteDocument(JSON.parse(text));
  } catch {
    return { kind: 'invalid', reason: 'invalid gzip, UTF-8, or JSON payload' };
  }
}
