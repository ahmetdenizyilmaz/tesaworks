export interface ClaudeHook { event: string; matcher: string; command: string }

/** The hooks of a Claude settings file, in its format
 *  `{ hooks: { Stop: [{ matcher, hooks: [{ type, command }] }] } }`. */
export function claudeHooks(settings: unknown): ClaudeHook[] {
  const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const list = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  return Object.entries(record(record(settings).hooks)).flatMap(([event, groups]) => list(groups).flatMap(group =>
    list(group.hooks).map(hook => ({
      event, matcher: text(group.matcher),
      command: text(hook.command) || text(hook.url) || text(hook.prompt) || text(hook.type) || 'Unknown hook',
    }))));
}
