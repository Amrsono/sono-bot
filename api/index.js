import { initDatabase } from '../src/db.js';
import { createRequestHandler } from '../src/server.js';

let handlerPromise = null;

async function getHandler() {
  if (!handlerPromise) {
    handlerPromise = initDatabase().then((db) => createRequestHandler(db));
  }
  return handlerPromise;
}

export default async function handler(req, res) {
  const handle = await getHandler();
  return handle(req, res);
}
