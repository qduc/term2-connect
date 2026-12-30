// Exact BFF operations, never a browser-supplied URL, header set, or daemon RPC method.
const id = '[A-Za-z0-9_-]{1,256}';
const session = `/api/agent/sessions/${id}`;
const config = new RegExp(`^/api/term2/sessions/${id}/config$`);
const reads = [
  '/api/agent/workspaces',
  `/api/agent/workspaces/${id}`,
  '/api/agent/sessions',
  '/api/agent/sessions/events',
  `${session}/events`,
  '/api/term2/models',
  '/api/term2/skills',
  '/api/term2/settings',
].map((p) => new RegExp(`^${p}$`));
const turns = new RegExp(`^${session}/(messages|abort|interactions/(?:[a-zA-Z0-9_:-]|%3A){1,256})$`);
export type RequestFrame = {
  type: 'request';
  id: number;
  method: string;
  path: string;
  body?: string;
  accept?: string;
  resume?: { size: number; digest: string };
};
export function permit(req: RequestFrame) {
  if (
    typeof req.path !== 'string' ||
    req.path.length > 8192 ||
    !/^\/api\/[a-zA-Z0-9_:%/-]+(?:\?[^#\r\n]*)?$/.test(req.path)
  )
    return false;
  const [path] = req.path.split('?');
  if (req.method === 'GET') return req.body === undefined && reads.some((r) => r.test(path));
  if (req.method !== 'POST' || typeof req.body !== 'string' || req.body.length > 1024 * 1024) return false;
  let data;
  try {
    data = JSON.parse(req.body);
  } catch {
    return false;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (new RegExp(`^${session}/delete$`).test(req.path)) return Object.keys(data).length === 0;
  if (config.test(path))
    return Object.keys(data).every((k) =>
      ['clientRequestId', 'expectedRevision', 'admission', 'modelSelection', 'reasoningEffort'].includes(k)
    );
  if (path === '/api/agent/sessions')
    return Object.keys(data).every((k) => ['workspaceId', 'assistantInstructions'].includes(k));
  return turns.test(path);
}
