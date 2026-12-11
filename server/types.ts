export type UserRole = 'admin' | 'staff' | 'attendance';

export interface AuthTokenPayload {
  uid: string;
  username: string;
  email: string;
  role: UserRole;
  storeId: string;
  isSuperAdmin: boolean;
  iat: number;
  exp: number;
}

export interface QueryFilterInput {
  field: string;
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains';
  value: unknown;
}

export interface QueryOrderInput {
  field: string;
  dir: 'asc' | 'desc';
}

export interface QueryRequestBody {
  collectionPath: string;
  filters?: QueryFilterInput[];
  orderBy?: QueryOrderInput[];
  limit?: number;
  startAfterId?: string;
}

export interface AggregateFieldSpec {
  alias: string;
  type: 'count' | 'sum';
  field?: string;
}

export interface AggregateRequestBody {
  collectionPath: string;
  filters?: QueryFilterInput[];
  fields: AggregateFieldSpec[];
}

export interface WriteOp {
  type: 'set' | 'update' | 'delete';
  path: string;
  data?: Record<string, unknown>;
  merge?: boolean;
}

export interface TransactionCommitBody {
  reads: Array<{ path: string; version: number }>;
  writes: WriteOp[];
}
