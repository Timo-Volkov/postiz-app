import { getRepostMode } from '@gitroom/helpers/utils/repost.mode';
import { readGlobalPlugIds } from '@gitroom/helpers/utils/global.plug.selection';
import { withDefaultDelay } from '@gitroom/helpers/utils/scheduled.delay';

// Never silently convert a quoted repost into a plain repost.
export function addCalendarReposts(settings: Record<string, any>, provider: string, ids: string[], defaultDelay: number) {
  const key = `plug--${provider}-repost-post-users--`;
  if (!ids.length || getRepostMode(settings[key + 'active'], settings[key + 'mode']) === 'quote') return null;
  const existing = Array.isArray(settings[key + 'integrations']) ? settings[key + 'integrations'] : [];
  const targets = new Map<string, { id: string }>();
  for (const target of existing) {
    if (target && typeof target.id === 'string') targets.set(target.id, target);
  }
  for (const id of ids) if (!targets.has(id)) targets.set(id, { id });
  return { ...settings, [key + 'active']: true, [key + 'mode']: 'repost',
    [key + 'integrations']: [...targets.values()],
    [key + 'delay']: String(withDefaultDelay(settings[key + 'delay'], defaultDelay, 1)) };
}
export function editCalendarPlugs(settings: Record<string, any>, add: string[], remove: string[]) {
  const ids = readGlobalPlugIds(settings);
  for (const id of remove) ids.delete(id);
  for (const id of add) ids.add(id);
  return { ...settings, globalPlugIds: [...ids] };
}
