// Proves the MONGODB_URI in .env actually connects, before anything is built
// on top of it. Run: npm run mongo:check
import 'dotenv/config';
import mongoose from 'mongoose';

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.log('FAIL MONGODB_URI is not set in server/.env');
  process.exit(1);
}

try {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });

  const { name, host } = mongoose.connection;
  console.log(`OK   connected to "${name}" on ${host}`);

  if (name === 'test') {
    console.log('WARN the database is "test" — add /consultation before the ? in MONGODB_URI');
  }

  const { version } = await mongoose.connection.db.admin().command({ buildInfo: 1 });
  console.log(`OK   MongoDB ${version}`);

  const cols = await mongoose.connection.db.listCollections().toArray();
  console.log(`OK   collections: ${cols.length ? cols.map((c) => c.name).join(', ') : '(none yet)'}`);

  await mongoose.disconnect();
} catch (error) {
  console.log(`FAIL ${error.name}: ${error.message.split('\n')[0]}`);
  process.exit(1);
}
