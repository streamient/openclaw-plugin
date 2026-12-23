import { createHash } from 'node:crypto';
import { createRouter } from './routing.js';

const sessionKey = ctx => ctx.sessionId && JSON.stringify([ctx.agentId, ctx.sessionId]);
const fingerprint = (agent, text) => createHash('sha256').update(JSON.stringify([agent, text.trim()])).digest('hex');

function retain(map, key, value) {
  if (!key) return;
  map.delete(key);
  if (map.size >= 512) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function createScopes(api, config, connection) {
  const routers = new Map();
  const sessions = new Map();
  const sources = new Map();
  for (const [agent, routes] of Object.entries(config.routes || {})) {
    if (!config.projects?.[agent] || !routes.length) throw new Error('Each routed agent needs a private default project and named routes.');
    if (routes.some(r => r.projectId === config.projects[agent] || Object.values(config.sharedProjects || {}).includes(r.projectId))) throw new Error('Keep routed, default and shared projects separate.');
    routers.set(agent, createRouter(routes));
  }

  function current(ctx) {
    const scope = ctx.runId && api.runContext.getRunContext({ runId: ctx.runId, namespace: 'route' });
    if (scope && scope.agent === ctx.agentId && (!ctx.sessionId || scope.session === ctx.sessionId)) return scope;
  }

  function select(ctx, message) {
    const resolve = routers.get(ctx.agentId);
    if (!resolve) return;
    if (!ctx.runId || !ctx.sessionId || ctx.jobId || (ctx.trigger && ctx.trigger !== 'user') || (ctx.inputProvenance && ctx.inputProvenance.kind !== 'external_user')) return;
    const key = sessionKey(ctx);
    const last = sessions.get(key);
    const previous = /\b(?:compare (?:them|both)|both products|the two products)\b/i.test(message) ? last?.pair : last?.projects;
    const route = resolve(message, previous);
    const projects = route.projects;
    const pair = projects.length === 1 ? [...new Set([...projects, ...(last?.pair || [])])].slice(0, 2) : projects;
    const scope = { agent: ctx.agentId, session: ctx.sessionId, projects: projects.length ? projects : [config.projects[ctx.agentId]], readOnly: Boolean(ctx.readOnly) };
    api.runContext.setRunContext({ runId: ctx.runId, namespace: 'route', value: scope });
    retain(sessions, key, { projects, pair, scope });
    // Detached compaction has a different run and session. Keep no transcript text.
    const digest = fingerprint(ctx.agentId, message);
    const target = !ctx.readOnly && scope.projects.length === 1 ? scope.projects[0] : null;
    retain(sources, digest, sources.has(digest) && sources.get(digest) !== target ? null : target);
    return { ...scope, query: route.query };
  }

  function targets(ctx, name, args) {
    const resolve = routers.get(ctx.agentId);
    const fallback = config.projects[ctx.agentId];
    if (!resolve) return [fallback];
    const writing = name === 'streamient_remember';
    let scope = current(ctx);
    if (ctx.memoryFlush) {
      const excerpt = args.userExcerpt?.trim();
      const verified = excerpt && ctx.resolveUserMessageExcerpt?.(excerpt);
      const project = verified && sources.get(fingerprint(ctx.agentId, verified));
      if (!project) throw new Error('Supply the complete original user message for one recent, unambiguous decision.');
      scope = { projects: [project] };
    }
    if (!scope) throw new Error('No verified Streamient route for this turn.');
    if (writing) {
      if (scope.readOnly || scope.projects.length !== 1) throw new Error('Saving requires one writable project. Name a single project.');
      const evidence = resolve([args.title, args.text].join(' '));
      if (evidence.explicit && (evidence.projects.length > 1 || (evidence.projects[0] || fallback) !== scope.projects[0])) throw new Error('The memory conflicts with the active Streamient project.');
    }
    return scope.projects;
  }

  async function guard(event, ctx) {
    if (!routers.has(ctx.agentId)) return;
    const dispatch = event.toolName === 'dispatch_action';
    const tool = dispatch ? event.params?.id : event.toolName;
    const match = /^(?:mcp:streamient:)?streamient__(\w+)$/i.exec(tool);
    if (!match) return;
    const scope = current({ ...ctx, runId: ctx.runId || event.runId });
    if (!scope) return;
    const args = dispatch ? event.params.args : event.params;
    const op = match[1].toLowerCase();
    const deny = { block: true, blockReason: 'Streamient request outside the active project. Use the scoped native tools or ask for one explicit project.' };
    const write = /^(?:store_|save_|create_|update_|delete_|ingest_|add_|remove_|trigger_)/.test(op);
    if (write && (!config.writes || scope.readOnly || scope.projects.length !== 1)) return deny;
    if (args?.project_id !== undefined && !scope.projects.includes(args.project_id)) return deny;
    if (/^(?:search_|list_|recall_|suggest_|store_|create_note|save_url|ingest_)/.test(op) && !args?.project_id) return deny;
    const record = /^(?:read|update|delete)_(memory|note|url|page)$/.exec(op);
    if (record) {
      try {
        for (const id of scope.projects) {
          if (await connection(config, id, ctx.abortSignal).get(record[1], args?.id)) return;
        }
      } catch { return deny; }
      return deny;
    }
    if (write && !args?.project_id) return deny;
  }

  return { select, guard, targets, has: agent => routers.has(agent), session: ctx => sessions.get(sessionKey(ctx))?.scope };
}
