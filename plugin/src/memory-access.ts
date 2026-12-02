import type { Scope } from './db.ts';

export interface ReadWindowInput {
  project_ids?: string[] | string;
  owner_agent_ids?: string[] | string;
  unassigned_project?: boolean;
}
function ids(value:string[]|string|undefined):string[]|undefined {
  if(value===undefined)return;
  const parsed=typeof value==='string'?JSON.parse(value):value;
  if(!Array.isArray(parsed)||parsed.length>200||parsed.some(v=>typeof v!=='string'||!v.trim()||v.length>200))throw new Error('invalid read window');
  return parsed;
}
export function validReadWindow(q: ReadWindowInput): boolean {
  try {
    ids(q.project_ids); ids(q.owner_agent_ids);
    return q.unassigned_project === undefined || typeof q.unassigned_project === 'boolean';
  } catch { return false; }
}
export function hasReadWindow(q: ReadWindowInput): boolean {
  return q.project_ids !== undefined || q.owner_agent_ids !== undefined || q.unassigned_project === true;
}

/** Optional narrowing, applied before ranking/count/limit. Never grants RLS access. */
export function memoryReadWindow(tx:any,q:ReadWindowInput) {
  const projects=ids(q.project_ids),owners=ids(q.owner_agent_ids);
  return tx`
    ${q.unassigned_project===true?tx`AND m.project_id IS NULL`:tx``}
    ${projects!==undefined?tx`AND (m.project_id IS NULL OR m.project_id = ANY(${projects}::text[]))`:tx``}
    ${owners!==undefined?tx`AND (
      m.scope IN ('workspace','public') OR m.agent_id = ANY(${owners}::text[])
      OR (m.scope='shared' AND EXISTS (
        SELECT 1 FROM agent_grants g WHERE g.workspace_id=m.workspace_id
        AND g.grantor_agent=m.agent_id AND g.grantee_agent=ANY(${owners}::text[]) AND 'read'=ANY(g.permissions)
      )))`:tx``}
  `;
}

/** Explicit visibility filter, defence in depth on top of RLS (mem_read). Alias: m. */
export function memoryVisibility(tx: any, scope: Scope) {
  return tx`AND m.workspace_id = ${scope.workspaceId} AND (
    ${scope.isAdmin}::boolean
    OR m.scope IN ('workspace', 'public')
    OR (m.scope = 'private' AND m.agent_id = ${scope.agentId})
    OR (m.scope = 'shared' AND EXISTS (
      SELECT 1 FROM agent_grants g WHERE g.workspace_id = ${scope.workspaceId}
        AND g.grantor_agent = m.agent_id AND g.grantee_agent = ${scope.agentId}
        AND 'read' = ANY(g.permissions)
    ))
    OR EXISTS (SELECT 1 FROM agents a WHERE a.workspace_id = ${scope.workspaceId}
      AND a.id = ${scope.agentId} AND a.is_main = true)
  )`;
}
