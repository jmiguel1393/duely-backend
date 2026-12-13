import { readFile } from 'node:fs/promises';

import { pool } from '../infrastructure/database/connection.js';

async function main(): Promise<void> {
  try {
    const sql = await readFile(new URL('../infrastructure/database/installment-follow-ups.sql', import.meta.url), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('duely-installment-follow-ups-migration'))");
      await client.query(sql);
      await client.query('COMMIT');
      console.log('Installment follow-ups migration completed.');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Installment follow-ups migration failed:', error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
