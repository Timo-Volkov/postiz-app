import { selectPostTags } from './select.post.tags';

describe('selectPostTags', () => {
  const available = [{ id: 'a', name: 'Postiz Manager' }, { id: 'b', name: 'Other' }];
  it('resolves names, IDs and legacy objects to canonical objects and deduplicates', () => {
    expect(selectPostTags(available, ['Postiz Manager', 'a', { value: 'Other', label: 'Other' }])).toEqual([
      { value: 'a', label: 'Postiz Manager' }, { value: 'b', label: 'Other' },
    ]);
  });
  it('rejects unknown and ambiguous names before creation, but accepts explicit IDs', () => {
    const duplicate = [...available, { id: 'c', name: 'Postiz Manager' }];
    expect(() => selectPostTags(duplicate, ['Postiz Manager'])).toThrow();
    expect(selectPostTags(duplicate, ['c'])).toEqual([{ value: 'c', label: 'Postiz Manager' }]);
    expect(() => selectPostTags(available, ['missing'])).toThrow();
    expect(() => selectPostTags(available, [{ value: 'a', label: 'Other' }])).toThrow();
    expect(selectPostTags(available, [])).toEqual([]);
  });
});
