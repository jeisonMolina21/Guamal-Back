import 'dotenv/config';
import mysql from 'mysql2/promise';

async function testConnection() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('❌ Define DATABASE_URL en .env antes de probar la conexión.');
    process.exit(1);
  }

  try {
    const connection = await mysql.createConnection(url);
    console.log('✅ Conexión exitosa a MariaDB via DATABASE_URL');
    const [rows] = await connection.query('SHOW TABLES;');
    console.log('Tablas existentes:', rows);
    await connection.end();
  } catch (error) {
    console.error('❌ Error conectando a MariaDB:', error);
    process.exit(1);
  }
}

testConnection();
