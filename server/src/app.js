import cors from 'cors';
import express from 'express';

import { errorHandler, notFound } from './middleware/error-handler.js';
import { authRouter } from './routes/auth.js';
import { callRouter } from './routes/call.js';

/// Builds the Express app. Separate from `index.js` so the server can be
/// mounted in a test without opening a port.
export function createApp() {
  const app = express();

  // The Flutter app is not a browser, so CORS is not what protects this API —
  // the bearer token is. It is enabled for the sake of a web build and local
  // tools like curl-from-a-page.
  app.use(cors());
  app.use(express.json({ limit: '256kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use('/auth', authRouter);
  app.use('/call', callRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
