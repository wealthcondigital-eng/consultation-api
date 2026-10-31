import mongoose from 'mongoose';

import { config } from '../config/env.js';

/// Opens the single connection the process shares.
///
/// Awaited before the server starts listening: accepting a request that then
/// hangs on a cold connection is worse than starting a second later.
export async function connectMongo() {
  mongoose.set('strictQuery', true);

  mongoose.connection.on('disconnected', () => {
    console.warn('[mongo] disconnected - the driver will retry on its own');
  });
  mongoose.connection.on('error', (error) => {
    console.error('[mongo] error:', error.message);
  });

  await mongoose.connect(config.mongoUri, {
    // Fail fast rather than queuing writes against a server that is not there.
    serverSelectionTimeoutMS: 10000,
  });

  const { name, host } = mongoose.connection;
  console.log(`[mongo] connected to "${name}" on ${host}`);
}

export async function disconnectMongo() {
  await mongoose.connection.close();
}
