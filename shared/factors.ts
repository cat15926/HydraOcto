export type FactorKind = 'observation' | 'expression' | 'note' | 'request' | 'message' | 'evidence' | 'obligation';
export interface FactorRef {
  kind: 'room-record' | 'source' | 'message' | 'evidence' | 'obligation';
  id: string;
  version: number;
}
export interface FactorView {
  id: string;
  roomId: string;
  /** Position within this authorized projection. */
  sequence: number;
  /** Only included on the issuer’s material-management view. */
  disclosureTo?:string[];
  createdAt: string;
  kind: FactorKind;
  issuer: string;
  memberId?: string;
  sourceRef: FactorRef;
  version: number;
  content: string;
  parentIds: string[];
  expressionOptions?: string[];
  obligationRef?: {
    id: string;
    revision: number;
    parentId?: string;
    ownerId: string;
    ownerGeneration: number;
    ownerRevision?: number;
    returnToId?: string;
    state: string;
    acceptance: string;
    version?: string;
  };
}
export interface OwnerRoomMaterial {
  id: string;
  kind: 'observation' | 'expression' | 'note';
  memberId?: string;
  content: string;
  expressionOptions?: string[];
  createdAt: string;
  revoked: boolean;
  sourceUnavailable: boolean;
}
export interface IssueFactorInput {
  requestId: string;
  memberId: string;
  content: string;
  publicExpression?: string;
  disclosureTo?: string[];
  expressionOptions?: string[];
}
export interface FactorNoteInput {
  requestId: string;
  content: string;
  parentIds?: string[];
}
