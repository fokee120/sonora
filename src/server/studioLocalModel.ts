export const defaultStudioEndpoint = 'http://127.0.0.1:11434/api/chat';

export function studioLocalEndpoint(input: unknown) {
  if (input === undefined || input === '') input = defaultStudioEndpoint;
  if (typeof input !== 'string' || input.length > 400) return;
  try {
    const url = new URL(input.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (url.pathname === '/') url.pathname = url.port === '11434' ? '/api/chat' : '/v1/chat/completions';
    if (url.pathname === '/v1') url.pathname = '/v1/chat/completions';
    const ollama = url.pathname === '/api/chat';
    if (!ollama && !/^\/(?:[\w.-]+\/)*chat\/completions$/.test(url.pathname)) return;
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    const loopback = ['127.0.0.1','[::1]'].includes(url.hostname) && !!url.port;
    const allowed = (process.env.SONORA_STUDIO_LOCAL_ENDPOINTS ?? '').split(',').map(value => value.trim());
    if (!loopback && !allowed.includes(url.href)) return;
    return { url:url.href, ollama };
  } catch { return; }
}
