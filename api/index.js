import { initDatabase } from '../src/db.js';
import { createRequestHandler } from '../src/server.js';

let handlerPromise = null;

async function getHandler() {
  if (!handlerPromise) {
    handlerPromise = initDatabase()
      .then((db) => createRequestHandler(db))
      .catch((err) => {
        handlerPromise = null;
        throw err;
      });
  }
  return handlerPromise;
}

export default async function handler(req, res) {
  try {
    const handle = await getHandler();
    return await handle(req, res);
  } catch (err) {
    console.error('Vercel handler error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }));
  }
}
