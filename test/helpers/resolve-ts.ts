/**
 * Lets Node run the TypeScript sources in place. Loaded with `node --import`.
 *
 * Node strips the types from a .ts file as it loads it, but it does not
 * resolve imports the way tsc does. The sources import `./connect.js`, the
 * file tsc emits, because NodeNext resolution requires that; tsc finds
 * `./connect.ts` behind it, and this hook does the same for Node.
 */
import { registerHooks } from 'node:module';

registerHooks({
    resolve(specifier, context, nextResolve) {
        const relative = specifier.startsWith('./') || specifier.startsWith('../');
        if (relative && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
            try {
                return nextResolve(`${specifier.slice(0, -'.js'.length)}.ts`, context);
            } catch {
                // No TypeScript source beside it, so it names a real .js file.
            }
        }
        return nextResolve(specifier, context);
    },
});
