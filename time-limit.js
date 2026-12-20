const LOAD_LIMIT_MS = 30000;

// A request that fails ends by itself. One that never answers needs a deadline,
// or whatever is waiting for it stays locked.
export function withTimeLimit(promise, message, ms = LOAD_LIMIT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// The browser keeps loading after the deadline, so a later attempt can still succeed.
export function importModule(url) {
  return withTimeLimit(import(url), `Loading ${new URL(url, import.meta.url).hostname || 'a file'} took too long`);
}
