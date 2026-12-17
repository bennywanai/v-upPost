/**
 * A scripted stand-in for provider APIs. Routes are [method, urlPrefixOrRegex, handler];
 * a handler returns a Response, or a plain object that becomes a JSON 200.
 * Handlers that are arrays are consumed one entry per call (the last one repeats).
 */
export function fakeFetch(routes) {
  const calls = [];
  const counters = new Map();
  const fn = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, init });
    for (const [i, [m, match, handler]] of routes.entries()) {
      if (m !== method) continue;
      if (typeof match === 'string' ? !url.startsWith(match) : !match.test(url)) continue;
      let h = handler;
      if (Array.isArray(handler)) {
        const n = counters.get(i) ?? 0;
        counters.set(i, n + 1);
        h = handler[Math.min(n, handler.length - 1)];
      }
      const out = typeof h === 'function' ? await h(url, init) : h;
      return out instanceof Response ? out : Response.json(out);
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  };
  fn.calls = calls;
  fn.find = (method, prefix) => calls.filter((c) => c.method === method && c.url.startsWith(prefix));
  return fn;
}

export const bodyParams = (init) => Object.fromEntries(new URLSearchParams(init.body.toString()));
export const noSleep = async () => {};
