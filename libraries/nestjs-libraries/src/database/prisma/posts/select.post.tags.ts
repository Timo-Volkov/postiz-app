import { BadRequestException } from '@nestjs/common';

type AvailableTag = { id: string; name: string };
export function selectPostTags(available: AvailableTag[], requested: unknown): { value: string; label: string }[] {
  if (!Array.isArray(requested)) throw new BadRequestException('Tags must be an array');
  const selected = new Map<string, { value: string; label: string }>();
  for (const entry of requested) {
    const key = typeof entry === 'string' ? entry : entry?.value;
    if (typeof key !== 'string' || !key.trim()) throw new BadRequestException('Invalid tag selection');
    const exactId = available.find(tag => tag.id === key);
    const matches = exactId ? [exactId] : available.filter(tag => tag.name === key);
    if (matches.length !== 1) throw new BadRequestException('Unknown or ambiguous tag: ' + key + '. List tags and select its ID.');
    const tag = matches[0];
    if (typeof entry !== 'string' && (typeof entry.label !== 'string' || entry.label !== tag.name)) {
      throw new BadRequestException('Tag label does not match the selected tag. Refresh the tag list.');
    }
    selected.set(tag.id, { value: tag.id, label: tag.name });
  }
  return [...selected.values()];
}
