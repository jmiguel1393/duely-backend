import pg from 'pg';
import { env } from '../../config/env.js';

const { Pool } = pg;

const databaseUrl = new URL(env.DATABASE_URL);
const sslMode = databaseUrl.searchParams.get('sslmode')?.toLowerCase();
const databaseRequiresSsl = env.DATABASE_SSL ?? (
  env.NODE_ENV === 'production' ||
  databaseUrl.hostname.endsWith('.render.com') ||
  sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full'
);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: databaseRequiresSsl
    ? { rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED }
    : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

pool.on('error', (error) => {
  console.error('Unexpected PostgreSQL error:', error);
});

export async function checkDatabaseConnection(): Promise<void> {
  const result = await pool.query('SELECT NOW()');

  console.log('PostgreSQL connected:', result.rows[0].now);
}