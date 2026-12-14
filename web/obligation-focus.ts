/** Restore only the focus still owned by this action; a user's newer focus always wins. */
export function canRestoreObligationFocus(origin:Element|null,active:Element|null,body:HTMLElement,disabledByThisAction=false):boolean {
  return !!origin && (active===origin || ((!origin.isConnected || disabledByThisAction) && (active===body || active===null)));
}
