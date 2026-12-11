// Vercel entry: the whole Practice Room server (API + live WebSocket) runs as one function.
// vercel.json rewrites /live and /api/* here; static files in public/ are served by Vercel's CDN.
export { default } from '../server/app.js';
