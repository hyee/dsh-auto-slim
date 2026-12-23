// Root-context access shared by index.js and delegation.js (ADR 0007).
//
// The two cordis generations this bundle supports expose the application's
// root context differently:
//
//   * 0.2.x (cordis 4.1.x): the constructor assigns `this.root = self` — an
//     OWN string property of the root context, inherited by every child
//     through the prototype chain. `ctx.root` reads resolve via
//     `Reflect.has` and never reach the strict resolver.
//   * 0.3.0 (cordis 4.2.0): the string property is GONE. `Context.root` is a
//     static symbol (`static root = symbols.root` in context.ts) and the
//     root context carries it as an own symbol key. Symbol reads are special
//     properties that bypass the resolver; reading the string property
//     `ctx.root` now throws `cannot get property "root" without inject` from
//     the ReflectService proxy — which is what broke plugin load on 0.3.0.
//
// `ROOT_KEY` picks the right key once at module load; `findRoot` validates
// the resolved value (own context objects and the minimal fake hosts of the
// tests have neither key) and falls back to `ctx`, which keeps the old
// `ctx.root ?? ctx` behaviour for every caller.
import { Context } from '@deepseek-ai/cordis';

export const ROOT_KEY = typeof Context?.root === 'symbol' ? Context.root : 'root';

export function findRoot(ctx, key) {
  const root = ctx ? ctx[key] : undefined;
  return root && root !== ctx && typeof root.on === 'function' ? root : ctx;
}

export function rootOf(ctx) {
  return findRoot(ctx, ROOT_KEY);
}
