import express from 'express';

import { errorHandler, notFound } from './middleware/error-handler.js';
import { authRouter } from './routes/auth.js';

/// Builds the Express app. Separate from `index.js` so the server can be
/// mounted in a test without opening a port.
export function createApp() {
  const app = express();

  // nginx on the same machine is the only proxy; trusting it (and only it)
  // makes `req.ip` the phone's address, which the rate limits count by.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');

  // No CORS. Nothing that calls this service is a browser — the app is native
  // — and allowing every origin would only let a web page someone is tricked
  // into opening make requests here on their behalf.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use('/auth', authRouter);
  // `/call` (WebRTC signalling) used to live here, with no authentication: any
  // caller could read or replace the offer for a channel. Calls signal through
  // the API's `/consultations/:id/signal`, which checks the caller is in the
  // consultation, so the old routes are gone rather than patched.

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
