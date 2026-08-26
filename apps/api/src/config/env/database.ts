// database/ — Postgres and Redis connection strings, plus the Neon control-plane credentials used to provision per-project databases.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const databaseEnvSchema = {
  // Database
  DATABASE_URL: Type.String(),
  // Redis
  REDIS_URL: Type.String(),
  // Neon — per-app Postgres provisioning (infra-side; never exposed to the
  // generation container beyond the resulting NEON_URL string). Two models:
  //   • project-per-app (preferred): NEON_ORG_ID set → each generated app gets
  //     its OWN Neon PROJECT `app-<projectId>` under the org (full isolation).
  //   • branch-per-app (legacy): NEON_PROJECT_ID set → a branch inside one
  //     shared project. Used only when NEON_ORG_ID is empty.
  NEON_API_KEY: Type.String({ default: '' }),
  NEON_PROJECT_ID: Type.String({ default: '' }),
  NEON_ORG_ID: Type.String({ default: '' }),
};
