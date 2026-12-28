import type { SkillSpec } from '../types.js';

/** A skill belongs to a domain via `domainId`, or a `<domain>-` / `domain:<domain>` id, name or tag. */
function belongsToDomain(skill: SkillSpec, domainId: string): boolean {
  const { domainId: owner, tags = [] } = skill as { domainId?: string; tags?: string[] };
  if (owner === domainId) return true;
  const domain = domainId.toLowerCase();
  return [skill.id, skill.name, ...tags].some(label => {
    const value = label.toLowerCase();
    return value === `domain:${domain}` || value.startsWith(`${domain}-`);
  });
}

/** Keep the shared recommendation pool small; the full catalog remains searchable. */
export function defaultSkillCandidates(skills: SkillSpec[], selected: string[] = [], options: { domainId?: string } = {}): SkillSpec[] {
  const explicit = new Set(selected.map(name => name.toLowerCase()));
  const { domainId } = options;
  return skills.filter(skill => {
    if (skill.ownerBotId) return true;
    if (explicit.has(skill.id.toLowerCase()) || explicit.has(skill.name.toLowerCase())) return true;
    if (domainId && belongsToDomain(skill, domainId)) return true;
    return skill.source === 'builtin' && ['planning', 'subagents'].includes(skill.id);
  });
}
