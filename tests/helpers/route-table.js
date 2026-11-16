/**
 * Every route the app serves, with its full path and the middleware in front
 * of it — read off the Express router rather than written down, so a new route
 * is included the moment it exists (Phase 30).
 *
 * @param {import('express').Express} app
 * @returns {Array<{ method: string, path: string, handlers: Function[] }>}
 */
export function routeTable(app) {
  const routes = [];

  const prefixOf = (layer) => {
    if (layer.regexp?.fast_slash) return '';
    // Express 4 compiles a mount path like `/tenant` to `^\/tenant\/?(?=\/|$)`.
    const source = layer.regexp?.source ?? '';
    const cut = source.indexOf(String.raw`\/?(?=`);
    const head = cut === -1 ? source : source.slice(0, cut);
    return head
      .replace(/^\^/, '')
      .split(String.raw`\/`)
      .join('/');
  };

  const walk = (stack, prefix, inherited) => {
    const before = [...inherited];
    for (const layer of stack) {
      if (layer.route) {
        for (const [method, enabled] of Object.entries(layer.route.methods)) {
          if (!enabled) continue;
          routes.push({
            method: method.toUpperCase(),
            path: `${prefix}${layer.route.path}`.replace(/\/+/g, '/'),
            handlers: [...before, ...layer.route.stack.map((l) => l.handle)],
          });
        }
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, prefix + prefixOf(layer), before);
      } else {
        // `router.use(fn)` applies to every route registered after it.
        before.push(layer.handle);
      }
    }
  };

  walk(app._router.stack, '', []);
  return routes;
}
