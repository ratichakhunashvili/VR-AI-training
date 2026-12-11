import server, { PORT, logStartup } from './app.js';

// On Vercel the platform runs the exported server (api/server.js) and must not listen itself.
if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`Practice Room running at http://localhost:${PORT}`);
    logStartup();
  });
}
