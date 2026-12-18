import { config } from '../config.js';
import { createPool, migrate } from './index.js';

const db = createPool(config.databaseUrl);
const ran = await migrate(db);
console.log(ran.length ? `Applied migrations: ${ran.join(', ')}` : 'Database is up to date.');
await db.end();
