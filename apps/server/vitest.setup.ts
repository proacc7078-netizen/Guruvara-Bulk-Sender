// Test setup hook.
//
// This file is not currently referenced by apps/server/vitest.config.ts or the
// root vitest.config.ts. Do not delete process.env.DATABASE_URL here: the global
// Prisma singleton in config/db.ts is constructed at import time, so deleting the
// env var later cannot retarget that already-constructed client. Tests that need
// isolation must inject an explicit PrismaClient or mock the config/db module.
