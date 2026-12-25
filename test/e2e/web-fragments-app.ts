/** Serves the applications in `test/fixtures` as fragments of an app shell. */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listen, type AppServer } from './app-server.ts';

/**
 * The `dist` folder of Web Fragments. By default, that's the version from npm. To test a build of your own, set
 * `WEB_FRAGMENTS_DIR` to the folder of its package.
 */
const DIST = process.env['WEB_FRAGMENTS_DIR']
	? path.resolve(process.env['WEB_FRAGMENTS_DIR'], 'dist')
	: path.dirname(fileURLToPath(import.meta.resolve('web-fragments')));

/** Everything that the applications in `test/fixtures` load. */
const ROUTES = ['/', '/app.js', '/labels.js', '/worker.js', '/api/:_*'];

/** The same path as on development servers that don't bundle. */
const LIBRARY = '/node_modules/web-fragments/dist/';

const SHELL_FILES: Record<string, string> = {
	'/': `<!doctype html>
<title>An app shell</title>
<script type="module" src="/shell.js"></script>
<h1>The app shell</h1>
<web-fragment fragment-id="app"></web-fragment>
`,
	'/shell.js': `import { initializeWebFragments } from '${LIBRARY}elements.js';
initializeWebFragments();
`,
};

/**
 * Starts an app shell that shows the application as its only fragment, at the same path. With piercing, the response for
 * the page already contains the fragment. Without, the browser loads it later.
 *
 * ```ts
 * const app = await startApp('widgets');
 * const shell = await startShell(app, { piercing: true });
 * ```
 */
export async function startShell(app: AppServer, { piercing }: { piercing: boolean }): Promise<AppServer> {
	const load = (file: string): Promise<unknown> => import(pathToFileURL(path.join(DIST, file)).href);
	const { FragmentGateway } = (await load('gateway.js')) as typeof import('web-fragments/gateway');
	const { getNodeMiddleware } = (await load('gateway/node.js')) as typeof import('web-fragments/gateway/node');

	const gateway = new FragmentGateway();
	gateway.registerFragment({ fragmentId: 'app', piercing, routePatterns: ROUTES, endpoint: app.url.slice(0, -1) });
	const middleware = getNodeMiddleware(gateway);
	return listen((request, response) => {
		void middleware(request, response, () => {
			const { pathname } = new URL(request.url ?? '/', 'http://localhost');
			const file = path.join(DIST, path.basename(pathname));
			const isLibrary = pathname.startsWith(LIBRARY) && existsSync(file);
			const body = isLibrary ? readFileSync(file) : SHELL_FILES[pathname];
			const type = pathname === '/' ? 'text/html' : 'text/javascript';
			response.writeHead(body === undefined ? 404 : 200, { 'content-type': type, 'cache-control': 'no-store' });
			response.end(body);
		});
	});
}
