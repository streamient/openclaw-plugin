const ignored = /(^[ \t]*>[^\n]*|```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|`[^`\n]*(?:`|$)|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|\b(?:[a-z][a-z\d+.-]{0,31}:\/\/|www\.)[^\s<>()]+|(?<![\w.+%-])[\w.+%-]+@(?:[\w-]+\.)+[\w-]+)/gimu;
const personal = /^(?:(?:back|switch|return) to (?:my )?personal(?: (?:scope|project))?|personal(?: (?:scope|topic))?|new topic|unrelated(?: question)?)(?:[\s]*[,.:!?—-][\s]*|$)/iu;
const preference = /\b(?:my personal (?:preference|notes|plans?)|my (?:food|music|travel|reading) preferences?|i (?:prefer|like|love|dislike|hate))\b/iu;
const followUp = /^(?:and\b|also\b|(?:but )?what about\b|how about\b|follow[ -]?up\b|compare (?:them|both)\b|what else\b|(?:can|could|would) you (?:elaborate|expand|continue|explain (?:that|those|it))\b)|\b(?:(?:both products|the two products)|did we\b[^.!?]*\b(?:that|those|the same)|that (?:one|change|decision|approach|feature|issue|project)|(?:does|did|is|are|was|were|can|could|would|will|should) (?:it|they|that|those)|(?:fix|explain|show|do|test|check) (?:it|that|those))\b/iu;
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const key = value => value.toLowerCase().replace(/[ſς]/gu, letter => letter === 'ſ' ? 's' : 'σ');
const resolution = /\b(?:(?:that|this|it) worked|it works now|(?:fixed|solved|resolved) (?:it|the issue|the problem))\b|^(?:fixed|solved|resolved)(?=$|[.!?,])/iu;

export function createRouter(routes) {
  if (!Array.isArray(routes)) throw new TypeError('Expected an array of Streamient routes.');
  const terms = new Map();
  const names = [];
  const projectIds = new Set();
  for (const { name, projectId, aliases = [] } of routes) {
    if (typeof projectId !== 'string' || !/^[a-f0-9]{24}$/.test(projectId) || projectIds.has(projectId)) throw new TypeError('Invalid or duplicate Streamient route project ID.');
    if (!Array.isArray(aliases)) throw new TypeError('Expected an array of Streamient route aliases.');
    projectIds.add(projectId);
    for (const term of [name, ...aliases]) {
      if (typeof term !== 'string' || term.trim() !== term || /[\p{Cc}\p{Cf}]/u.test(term) || !/[\p{L}\p{N}]/u.test(term) || terms.has(key(term))) throw new TypeError('Invalid or duplicate Streamient route name or alias.');
      terms.set(key(term), projectId);
      names.push(term);
    }
  }
  const labels = names.sort((a, b) => b.length - a.length).map(escape).join('|');
  const term = `(?<![\\p{L}\\p{M}\\p{N}_])(?:${labels})(?![\\p{L}\\p{M}\\p{N}_])`;
  const mention = labels && new RegExp(term, 'giu');
  const list = `${term}(?:\\s*(?:,\\s*(?:and\\s+)?|(?:and|or|vs\\.?)\\s+|&\\s*)${term})*`;
  const focus = labels && new RegExp(`^(?:(?:(?:in|for|regarding|about|switch to|back to|return to)\\s+)?(${list})\\s*[,;:—]\\s*|(?:switch to|back to|return to)\\s+(${list})(?:[.!?]\\s*|$))`, 'iu');
  const projectsFrom = input => [...new Set(Array.from(input.matchAll(mention), ([name]) => terms.get(key(name))))];

  return (message, previous = []) => {
    const query = message.trim();
    // Preserve source offsets so routing prefixes can be removed from the original query.
    const visible = query.replace(ignored, text => '\0'.repeat(text.length));
    const reset = personal.exec(visible);
    if (reset) return { projects: [], query: query.slice(reset?.[0].length ?? 0).trim() || query, explicit: true, personal: true };

    const prefix = focus && focus.exec(visible);
    if (!prefix && preference.test(visible)) return { projects: [], query, explicit: true, personal: true };
    const projects = mention ? projectsFrom(prefix?.[1] || prefix?.[2] || visible) : [];
    if (projects.length) return { projects, query: query.slice(prefix?.[0].length ?? 0).trim() || query, explicit: true, personal: false };

    // shortcut: Recognize text cues only, add trusted topic context if follow-ups need semantic matching.
    const retained = followUp.test(visible) || resolution.test(visible) ? [...new Set(previous.filter(id => projectIds.has(id)))] : [];
    return { projects: retained, query, explicit: false, personal: !retained.length };
  };
}
