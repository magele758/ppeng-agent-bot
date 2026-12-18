function isDirectSpend(pathname: string): boolean {
  if (pathname === '/api/chat' || pathname === '/api/chat/stream') return true;
  return pathname === '/api/scheduler/run';
}

function isCreateSpend(pathname: string): boolean {
  if (pathname === '/api/teams' || pathname === '/api/tasks') return true;
  return pathname === '/api/sessions';
}

function isSessionSpend(pathname: string): boolean {
  if (/^\/api\/sessions\/[^/]+\/(run|stream|messages)$/.test(pathname)) return true;
  return /^\/api\/sessions\/[^/]+\/(?:images|attachments)\/fetch-url$/.test(pathname);
}

function isApprovalSpend(pathname: string): boolean {
  return /^\/api\/approvals\/[^/]+\/(approve|reject)$/.test(pathname);
}

/** Rate-limit model spend and SSRF-capable fetch endpoints. */
export function isExpensiveEndpoint(method: string, pathname: string): boolean {
  if (method !== 'POST') return false;
  if (isDirectSpend(pathname)) return true;
  if (isCreateSpend(pathname)) return true;
  if (isSessionSpend(pathname)) return true;
  return isApprovalSpend(pathname);
}
