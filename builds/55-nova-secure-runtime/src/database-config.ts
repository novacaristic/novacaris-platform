import { readFileSync } from "node:fs";

/** On AWS, ECS injects DB_USERNAME/DB_PASSWORD from the RDS-managed secret; build the URL from parts. */
export function databaseUrlFromEnvironment(env: NodeJS.ProcessEnv): string | undefined {
  if (env.DATABASE_URL?.trim()) return env.DATABASE_URL.trim();
  const { DB_HOST, DB_PORT, DB_NAME, DB_USERNAME, DB_PASSWORD } = env;
  if (!DB_HOST || !DB_NAME || !DB_USERNAME || !DB_PASSWORD) return undefined;
  return `postgresql://${encodeURIComponent(DB_USERNAME)}:${encodeURIComponent(DB_PASSWORD)}@${DB_HOST}:${DB_PORT || "5432"}/${encodeURIComponent(DB_NAME)}`;
}

/** Verified TLS to PostgreSQL. On RDS, point NOVA_DATABASE_SSL_CA_FILE at the RDS CA bundle baked into the image. */
export function databaseSslFromEnvironment(env: NodeJS.ProcessEnv): false | { rejectUnauthorized: true; ca?: string } {
  if (env.NOVA_DATABASE_SSL !== "true") return false;
  const caFile = env.NOVA_DATABASE_SSL_CA_FILE?.trim();
  return caFile ? { rejectUnauthorized: true, ca: readFileSync(caFile, "utf8") } : { rejectUnauthorized: true };
}
