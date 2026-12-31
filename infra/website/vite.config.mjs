import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Mirror the Worker's account-only fallback for Clerk's nested verification routes.
function accountPages(server) {
	server.middlewares.use((req, _, next) => {
		if (/^\/account(?:\/|\?|$)/.test(req.url)) req.url = '/account/index.html';
		next();
	});
}

export default defineConfig({
	plugins: [react(), tailwindcss(), {
		name: 'pizza-account',
		configureServer: accountPages,
		configurePreviewServer: accountPages,
	}],
	build: { sourcemap: false, rollupOptions: { input: ['index.html', 'account/index.html'] } },
	server: { host: '127.0.0.1', port: 4175, strictPort: true },
});
