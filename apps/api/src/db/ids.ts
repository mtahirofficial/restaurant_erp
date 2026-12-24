import { randomUUID } from 'node:crypto';

/** UUID v4 is generated in application code so both engines use the same representation. */
export const createRecordId = (): string => randomUUID();
