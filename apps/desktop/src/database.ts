import Database from '@tauri-apps/plugin-sql';

let database: ReturnType<typeof Database.load> | undefined;
let provisioningInProgress = false;

/** Opens the app-local SQLite database and runs the embedded, versioned migrations. */
export async function initializeLocalDatabase() {
  if (provisioningInProgress) throw new Error('Local database is paused during provisioning.');
  database ??= Database.load('sqlite:restaurant.db');
  return database;
}

/** The native provisioning command must run without the SQL plugin holding the active file. */
export async function closeLocalDatabaseForProvisioning() {
  if (provisioningInProgress) throw new Error('Provisioning is already in progress.');
  provisioningInProgress = true;
  try {
    if (database) await (await database).close();
    database = undefined;
  } catch (error) {
    provisioningInProgress = false;
    throw error;
  }
}

export function resumeLocalDatabaseAfterProvisioning() {
  provisioningInProgress = false;
}
