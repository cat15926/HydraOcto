export interface WorkspaceChangeBlock { owner: 'project-preview-manager'; state: 'running' | 'stopping' | 'unknown'; message: string; }

export interface ProjectPreviewState {
  /** Historical display only; does not authorize the old workspace. */
  previousAuthorization?: true;
  /** Restored bounded journal snapshot; may omit output not saved before a crash. */
  restoredLogSnapshot?: true;
  teardown?: 'pending' | 'confirmed' | 'unknown';
  status: 'idle' | 'starting' | 'running' | 'stopped' | 'failed';
  id?: string;
  url?: string;
  entry?: string;
  mode?: 'service';
  snapshot?: string;
  download?: {lock:string; count:number};
  logs: { time: string; message: string }[];
}

export interface PreviewHttpRequest {
  path: string; method: 'GET'|'POST'|'HEAD'; contentType: string; body: string;
}
export interface PreviewHttpResponse { status:number; mime:string; body:string }
export interface ProjectServiceRequest {
  grant: import('./collaboration.js').WorkspaceGrant;
  signal: AbortSignal;
  verify():void;
  /** Trusted adapter fact after exact service exit and lease release; never model output. */
  teardown?(confirmed:boolean):void;
  log(message:string):void;
  allowDownload(lock:string, packages:string[]):Promise<boolean>;
  listening(request:(input:PreviewHttpRequest)=>Promise<PreviewHttpResponse>):void;
  snapshot(sha:string):void;
}
