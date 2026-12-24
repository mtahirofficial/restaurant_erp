export type Identifier = string;

export interface BranchSummary {
  id: Identifier;
  name: string;
}

export interface OfflineAuthorizationGrant {
  version: 1;
  organizationId: Identifier;
  organizationCode: string;
  userId: Identifier;
  deviceId: Identifier;
  username: string;
  branchId: Identifier | null;
  name: string;
  email: string;
  roles: string[];
  permissions: string[];
  branches: BranchSummary[];
  issuedAt: number;
  expiresAt: number;
}

export interface AuthenticatedUser {
  id: Identifier;
  organizationId: Identifier;
  username: string;
  email: string;
  name: string;
  status: string;
  roles: string[];
  permissions: string[];
  branches: BranchSummary[];
}

export interface ApiErrorResponse {
  error: { code: string; message: string };
}

export interface SyncEventEnvelope {
  id: Identifier;
  idempotencyKey: Identifier;
  sequence: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payloadVersion: 1 | 2;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export interface SyncAcknowledgement {
  id: Identifier;
  status: 'received' | 'applied' | 'retryable_error' | 'permanent_error';
  processingState?:
    | 'received'
    | 'validated'
    | 'pending_application'
    | 'applied'
    | 'rejected'
    | 'conflict'
    | 'retryable_failure'
    | 'permanently_failed';
  duplicate?: boolean;
  code?: string;
  message?: string;
  result?: unknown;
}

export interface SyncStatus {
  deviceId: Identifier;
  branchId: Identifier;
  lastReceivedSequence: number;
  lastSuccessfulUploadAt: string | null;
  failedCount: number;
}

export * from './sync-events.js';
export * from './reports.js';
