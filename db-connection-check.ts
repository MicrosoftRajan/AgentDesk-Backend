import { parseEnv } from "./src/config/env";
import { createDatabase } from "./src/config/database";

async function main() {
  const env = parseEnv(process.env);
  const database = createDatabase(env);
  const client = await database.pool.connect();

  try {
    const stream = (client as any).connection?.stream;

    console.log("CLIENT-SIDE TLS CHECK:");
    console.log({
      encrypted: stream?.encrypted === true,
      certificateAuthorized: stream?.authorized === true,
      authorizationError: stream?.authorizationError ?? null,
    });

    const result = await client.query(`
      SELECT current_database() AS database,
             current_user AS connected_role
    `);

    console.log("DATABASE:", result.rows[0]);
  } finally {
    client.release();
    await database.close();
  }
}

main().catch((error) => {
  console.error("CHECK FAILED:", error.message);
  process.exitCode = 1;
});
