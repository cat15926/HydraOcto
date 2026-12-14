export type ObligationOperation = 'signal'|'cancel'|'retry'|'reassign'|'accept'|'approve-external';
export type ObligationForm = Exclude<ObligationOperation,'accept'|'approve-external'>;
export type ObligationRequest = {op:ObligationOperation; fields:Record<string,unknown>};
export interface ObligationDraft {
  action?:ObligationForm; note:string; target:string; externalChoice:string; error:string;
  open:boolean; formRevision:number; busy:boolean; pending?:ObligationRequest;
  settled?:ObligationRequest; refreshState?:'loading'|'failed';
}

/** App-lifetime only: drafts can contain private observations and must never enter browser storage. */
export class ObligationDraftStore {
  private rows=new Map<string,ObligationDraft>();
  private listeners=new Map<string,Set<()=>void>>();
  key(conversationId:string,obligationId:string) { return JSON.stringify([conversationId,obligationId]); }
  read(key:string,revision:number):ObligationDraft {
    let row=this.rows.get(key);
    if(!row) {row={note:'',target:'',externalChoice:'',error:'',open:false,formRevision:revision,busy:false};this.rows.set(key,row);}
    return row;
  }
  subscribe(key:string,listener:()=>void) {
    const set=this.listeners.get(key)??new Set<()=>void>(); set.add(listener);this.listeners.set(key,set);
    return ()=>{set.delete(listener);if(!set.size)this.listeners.delete(key);};
  }
  patch(key:string,fields:Partial<ObligationDraft>) {
    const row=this.rows.get(key); if(!row)return;
    if(Object.entries(fields).every(([field,value])=>row[field as keyof ObligationDraft]===value))return;
    this.rows.set(key,{...row,...fields});this.listeners.get(key)?.forEach(listener=>listener());
  }
  resetForm(key:string) {
    this.patch(key,{action:undefined,note:'',target:'',error:'',pending:undefined,busy:false,settled:undefined,refreshState:undefined});
  }
  start(key:string,request:ObligationRequest) {
    const row=this.rows.get(key);if(!row||row.busy||row.refreshState)return false;
    this.patch(key,{busy:true,pending:request,error:'',settled:undefined});return true;
  }
  finish(key:string,request:ObligationRequest,error?:{message:string;retryable:boolean}) {
    const row=this.rows.get(key);
    // An unmounted view's late result cannot overwrite a newer request or resurrect a cleared form.
    if(!row?.busy||row.pending!==request)return false;
    if(error)this.patch(key,{busy:false,pending:error.retryable?request:undefined,error:error.message});
    else this.patch(key,{action:undefined,note:'',target:'',error:'',pending:undefined,busy:false,settled:request,refreshState:'loading'});
    return true;
  }
  retryRefresh(key:string) {
    const row=this.rows.get(key);
    if(!row?.settled||row.refreshState!=='failed')return undefined;
    this.patch(key,{refreshState:'loading'});return row.settled;
  }
  finishRefresh(key:string,request:ObligationRequest,failed:boolean) {
    const row=this.rows.get(key);
    if(row?.settled!==request||row.refreshState!=='loading')return false;
    this.patch(key,{refreshState:failed?'failed':undefined,settled:failed?request:undefined});return true;
  }
}
