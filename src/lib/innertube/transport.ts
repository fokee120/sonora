import { Capacitor, CapacitorHttp } from '@capacitor/core';

/**
 * HTTP transport for client-side InnerTube / provider calls.
 *
 * On native (Capacitor iOS) requests go through CapacitorHttp so headers
 * browser fetch forbids — User-Agent, Origin, Referer, X-YouTube-Client-*
 * — can be set exactly as the server client set them, and CORS does not
 * apply. On web (dev / LOCAL_ONLY in a browser) plain fetch is used;
 * forbidden headers are dropped by the browser, which is acceptable for
 * development but is why the IPA must use the native path.
 *
 * The global CapacitorHttp fetch patch stays disabled (capacitor.config):
 * only explicit calls through here use the native stack, so Blob/streaming
 * semantics elsewhere are untouched.
 */

export interface HttpResult<T> {
  status: number;
  data: T;
  headers: Record<string, string>;
}

export interface HttpRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** JSON-serializable body (objects are sent as JSON). */
  data?: unknown;
  responseType?: 'json' | 'text' | 'blob' | 'arraybuffer';
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const isNativeTransport = (): boolean => Capacitor.isNativePlatform();

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Decode a data: URL locally. This must NEVER reach CapacitorHttp: iOS
 * URLSession answers a data: task with a plain URLResponse (not
 * HTTPURLResponse), and Capacitor 8.7.1's HttpRequestHandler does
 * `response as! HTTPURLResponse`, which aborts the whole app
 * (swift_dynamicCastFailure on the NSURLSession delegate queue).
 * Synced profile pictures / playlist covers are legitimately
 * data:image/...;base64 URLs, so connected cold start hit this
 * deterministically. Returns null for non-data: URLs.
 */
export function decodeDataUrl(url: string): { contentType: string; bytes: Uint8Array } | null {
  if (!/^data:/i.test(url)) return null;
  const comma = url.indexOf(',');
  if (comma < 0) throw Error('Malformed data: URL');
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  const isBase64 = /;base64$/i.test(meta);
  const contentType = (isBase64 ? meta.slice(0, -7) : meta) || 'text/plain;charset=US-ASCII';
  const bytes = isBase64
    ? base64ToBytes(payload.replace(/\s/g, ''))
    : new TextEncoder().encode(decodeURIComponent(payload));
  return { contentType, bytes };
}

function dataUrlResult<T>(url: string, responseType: HttpRequestOptions['responseType']): HttpResult<T> | null {
  const decoded = decodeDataUrl(url);
  if (!decoded) return null;
  const { contentType, bytes } = decoded;
  let payload: any;
  if (responseType === 'blob') payload = new Blob([bytes.buffer as ArrayBuffer], { type: contentType.split(';')[0] });
  else if (responseType === 'arraybuffer') payload = bytes.buffer;
  else {
    const text = new TextDecoder().decode(bytes);
    payload = responseType === 'json' ? JSON.parse(text) : text;
  }
  return { status: 200, data: payload as T, headers: { 'content-type': contentType } };
}

export async function httpRequest<T = any>(options: HttpRequestOptions): Promise<HttpResult<T>> {
  const { url, method = 'GET', headers = {}, data, responseType = 'json', timeoutMs = 15000, signal } = options;
  signal?.throwIfAborted();

  // data: URLs are decoded locally on every platform (see decodeDataUrl).
  const inline = dataUrlResult<T>(url, responseType);
  if (inline) return inline;

  if (isNativeTransport()) {
    // Only http(s) may reach CapacitorHttp. Any other scheme (blob:, file:,
    // capacitor:, relative) can produce a non-HTTP URLResponse and trip
    // Capacitor's forced `as! HTTPURLResponse` cast, aborting the app.
    // Reject instead so callers see an ordinary transport error.
    let protocol = '';
    try { protocol = new URL(url).protocol; } catch { /* relative/invalid */ }
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw Error('Refusing non-HTTP URL on native transport: ' + url.slice(0, 64));
    }
    // CapacitorHttp has no cancellation; race the abort signal so callers
    // stop waiting (the native request itself finishes in the background).
    const request = CapacitorHttp.request({
      url,
      method,
      headers,
      data,
      responseType: responseType === 'blob' || responseType === 'arraybuffer' ? 'arraybuffer' : responseType,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    const result = signal
      ? await Promise.race([
          request,
          new Promise<never>((_, reject) => {
            const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        ])
      : await request;
    let payload: any = result.data;
    if ((responseType === 'blob' || responseType === 'arraybuffer') && typeof payload === 'string') {
      // Native layer returns binary bodies base64-encoded.
      const bytes = base64ToBytes(payload);
      payload = responseType === 'blob'
        ? new Blob([bytes.buffer as ArrayBuffer], { type: result.headers?.['Content-Type'] || result.headers?.['content-type'] || '' })
        : bytes.buffer;
    }
    return { status: result.status, data: payload as T, headers: result.headers ?? {} };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: data === undefined ? undefined : typeof data === 'string' ? data : JSON.stringify(data),
      signal: controller.signal,
    });
    let payload: any;
    if (responseType === 'blob') payload = await response.blob();
    else if (responseType === 'arraybuffer') payload = await response.arrayBuffer();
    else if (responseType === 'text') payload = await response.text();
    else payload = await response.json().catch(() => null);
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { responseHeaders[key] = value; });
    return { status: response.status, data: payload as T, headers: responseHeaders };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
