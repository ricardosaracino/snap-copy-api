import { ConfigService } from '@nestjs/config';
import { Connection } from './connection.js';

const connection = new Connection();

try {

  const { engine, schema } = await connection.open(new ConfigService(), true);

  console.log(`Initialized SQLite ${engine}, schema ${schema}`);

} finally {

  await connection.close();
}
