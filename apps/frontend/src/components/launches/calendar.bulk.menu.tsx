'use client';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Post, Integration, Tags } from '@prisma/client';
import { CampaignSelector } from './campaigns.panel';
import { Integrations } from './calendar.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useGlobalPlugOptions } from '@gitroom/frontend/components/new-launch/global.plugs.section';
import { readGlobalPlugIds } from '@gitroom/helpers/utils/global.plug.selection';
import { fromUtc, newDayjs } from '@gitroom/frontend/components/layout/set.timezone';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
dayjs.extend(utc);

export type BulkPost = Post & { integration: Integration; tags: { tag: Tags }[] };
export type BulkAction =
  | { kind: 'reschedule' | 'send' | 'draft' | 'schedule' }
  | { kind: 'tags' | 'plugs'; add: string[]; remove: string[] }
  | { kind: 'reposts'; targets: string[] }
  | { kind: 'flexibility'; evergreen: boolean }
  | { kind: 'insertEvergreen' }
  | { kind: 'campaign'; campaignId: string | null };

type Changes = Record<string, boolean>;
const triState = (count: number, total: number) => count === 0 ? 0 : count === total ? 2 : 1;
const effective = (changes: Changes, id: string, initial: number) =>
  changes[id] === undefined ? initial : changes[id] ? 2 : 0;
const toggle = (changes: Changes, id: string, initial: number): Changes => ({
  ...changes, [id]: effective(changes, id, initial) === 0,
});
const toPatch = (changes: Changes) => ({
  add: Object.keys(changes).filter((id) => changes[id]),
  remove: Object.keys(changes).filter((id) => !changes[id]),
});

function TriCheckbox({ state, disabled, onClick, children }: {
  state: number; disabled?: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button type="button" role="checkbox" aria-checked={state === 1 ? 'mixed' : state === 2}
      disabled={disabled} onClick={onClick}
      className="flex items-center gap-2 w-full text-start px-2 py-1 rounded hover:bg-newColColor disabled:opacity-50">
      <span aria-hidden="true" className="flex shrink-0 items-center justify-center w-5 h-5 rounded border border-gray-500 text-xs font-bold"
        style={{ backgroundColor: state === 2 ? '#fff' : state === 1 ? '#777' : '#171717', color: state === 2 ? '#111' : '#fff' }}>
        {state === 2 ? '✓' : state === 1 ? '−' : ''}
      </span>
      {children}
    </button>
  );
}

function AccountPlugs({ account, posts, changes, setChanges, busy }: {
  account: Integrations; posts: BulkPost[]; changes: Changes;
  setChanges: React.Dispatch<React.SetStateAction<Changes>>; busy: boolean;
}) {
  const options = useGlobalPlugOptions(account.id, account.identifier);
  const t = useT();
  return <section className="flex flex-col gap-1">
    <div className="font-semibold text-xs opacity-70 px-2">{account.name} · {posts.length} {t('posts', 'posts')}</div>
    {!options.length && <span className="text-xs opacity-60 px-2">{t('calendar_no_plugs', 'No available presets')}</span>}
    {options.map((option) => {
      const initial = triState(posts.filter((p) => readGlobalPlugIds(p.settings).has(option.id)).length, posts.length);
      const state = effective(changes, option.id, initial);
      return <TriCheckbox key={option.id} state={state} disabled={busy || (!option.activated && state === 0)}
        onClick={() => setChanges((prev) => toggle(prev, option.id, initial))}>
        <span className="break-words">{option.name || option.title}{!option.activated && ' (unavailable)'}</span>
      </TriCheckbox>;
    })}
  </section>;
}

export function CalendarBulkMenu({ position, posts, integrations, busy, onClose, onSelectAll, onDeselectAll, onSubmit }: {
  position: { x: number; y: number }; posts: BulkPost[]; integrations: Integrations[];
  busy: boolean; onClose: () => void; onSelectAll: () => void; onDeselectAll: () => void;
  onSubmit: (action: BulkAction, date?: string) => Promise<void>;
}) {
  const fetch = useFetch();
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<'menu' | 'tags' | 'reposts' | 'plugs' | 'reschedule' | 'campaign'>('menu');
  const [campaignChoice, setCampaignChoice] = useState('__keep');
  const [tagList, setTagList] = useState<Tags[] | null>(null);
  const [tagError, setTagError] = useState(false);
  const [changes, setChanges] = useState<Changes>({});
  const [targets, setTargets] = useState<string[]>([]);
  const earliest = [...posts].sort((a,b) => fromUtc(a.publishDate).valueOf() - fromUtc(b.publishDate).valueOf())[0];
  const [date, setDate] = useState(earliest ? fromUtc(earliest.publishDate).format('YYYY-MM-DD') : '');
  useEffect(() => { panel.current?.focus(); }, []);
  useEffect(() => {
    if (view !== 'tags') return;
    let active = true;
    setTagError(false);
    setTagList(null);
    fetch('/posts/tags').then(async (response) => {
      if (!response.ok) throw new Error('Could not load tags');
      const data = await response.json();
      if (!Array.isArray(data.tags)) throw new Error('Could not load tags');
      if (active) setTagList(data.tags);
    }).catch(() => { if (active) setTagError(true); });
    return () => { active = false; };
  }, [view, fetch]);

  const open = (next: typeof view) => { setChanges({}); setTargets([]); setView(next); };
  const button = (label: string, click: () => void, disabled = false) => (
    <button type="button" className="w-full text-start px-2 py-2 rounded hover:bg-newColColor disabled:opacity-50"
      disabled={busy || disabled} onClick={click}>{label}</button>
  );
  const sourceAccounts = integrations.filter((a) => posts.some((p) => p.integration.id === a.id));
  const eligible = integrations.filter((a) => !a.disabled && !a.inBetweenSteps && ['x','nostr'].includes(a.identifier) &&
    posts.some((p) => p.integration.providerIdentifier === a.identifier && p.integration.id !== a.id));
  const width = Math.min(350, window.innerWidth - 16);
  return createPortal(
    <div className="fixed inset-0 z-[100]" onPointerDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
      onContextMenu={(e) => e.preventDefault()}>
      <div ref={panel} tabIndex={-1} role="dialog" aria-label={t('calendar_bulk_actions','Bulk actions')}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape' && !busy) onClose(); }}
        className="absolute bg-newBgColor text-textColor shadow-xl border border-tableBorder rounded-lg p-2 flex flex-col gap-1 overflow-y-auto"
        style={{ width, left: Math.max(8, Math.min(position.x, window.innerWidth - width - 8)),
          top: Math.max(8, Math.min(position.y, window.innerHeight - Math.min(450, window.innerHeight - 16) - 8)),
          maxHeight: Math.min(450, window.innerHeight - 16) }}>
        <div className="px-2 py-1 text-xs opacity-70" role="status">{posts.length} {t('calendar_posts_selected', 'posts selected')}</div>
        {view === 'menu' ? <>
          {button(t('calendar_reschedule_selected', 'Reschedule selected'), () => open('reschedule'))}
          {button(t('calendar_send_now', 'Send now'), () => {
            if (window.confirm(t('calendar_confirm_send','Send all selected posts now? This includes drafts.'))) void onSubmit({ kind: 'send' });
          })}
          <hr className="border-tableBorder" />
          {button(t('assign_campaign', 'Assign campaign'), () => { setCampaignChoice('__keep'); open('campaign'); })}
          {button(t('calendar_edit_tags', 'Edit tags'), () => open('tags'))}
          {button(t('calendar_add_reposts', 'Add reposts'), () => open('reposts'), !eligible.length)}
          {button(t('calendar_edit_auto_plugs', 'Edit Auto Plugs'), () => open('plugs'))}
          <hr className="border-tableBorder" />
          {button('Mark as Evergreen', () => void onSubmit({kind:'flexibility',evergreen:true}))}
          {button('Mark as Fixed', () => void onSubmit({kind:'flexibility',evergreen:false}))}
          {button('Insert & shift evergreen', () => void onSubmit({kind:'insertEvergreen'}), !posts.every(p=>p.state==='DRAFT'))}
          {button(t('calendar_set_draft', 'Set as draft'), () => void onSubmit({ kind: 'draft' }), !posts.some((p) => p.state === 'QUEUE'))}
          {button(t('calendar_set_scheduled', 'Set as scheduled'), () => void onSubmit({ kind: 'schedule' }), !posts.some((p) => p.state === 'DRAFT'))}
          <hr className="border-tableBorder" />
          {button(t('calendar_select_all', 'Select all'), onSelectAll)}
          {button(t('calendar_deselect_all', 'Deselect all'), onDeselectAll)}
        </> : <>
          {button('‹ ' + t('back', 'Back'), () => open('menu'))}
          {view === 'reschedule' && <>
            <label className="px-2 text-xs">{t('calendar_first_post_day', 'New day for the first selected post')}</label>
            <input type="date" value={date} min={newDayjs().format('YYYY-MM-DD')} disabled={busy}
              onChange={(e) => setDate(e.target.value)} className="bg-newColColor rounded p-2 mx-2" />
            <span className="text-xs opacity-70 px-2">{t('calendar_keep_times','Keep local times and relative days.')}</span>
            {button(t('apply','Apply'), () => void onSubmit({ kind: 'reschedule' }, date), !date)}
          </>}
          {view === 'campaign' && <>
            <CampaignSelector value={campaignChoice} onChange={setCampaignChoice} disabled={busy} />
            {button(t('apply','Apply'), () => void onSubmit({kind:'campaign', campaignId: campaignChoice || null}), campaignChoice === '__keep')}
          </>}
          {view === 'tags' && <>
            {tagError ? <span className="px-2 text-xs">{t('calendar_tags_failed','Could not load tags')}</span> :
              !tagList ? <span className="px-2 text-xs">{t('loading','Loading…')}</span> :
              tagList.map((tag) => {
                const initial = triState(posts.filter((p) => p.tags.some((item) => item.tag.id === tag.id)).length, posts.length);
                return <TriCheckbox key={tag.id} state={effective(changes, tag.id, initial)} disabled={busy}
                  onClick={() => setChanges((prev) => toggle(prev, tag.id, initial))}>
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: tag.color }} />
                  <span className="break-words">{tag.name}</span>
                </TriCheckbox>;
              })}
            {button(t('apply','Apply'), () => void onSubmit({ kind: 'tags', ...toPatch(changes) }), !Object.keys(changes).length)}
          </>}
          {view === 'reposts' && <>
            <span className="px-2 text-xs opacity-70">{t('calendar_repost_hint','Adds native reposts on matching platforms. Existing quoted reposts are not changed.')}</span>
            {eligible.map((a) => <label key={a.id} className="flex gap-2 items-center px-2 py-1 cursor-pointer">
              <input type="checkbox" checked={targets.includes(a.id)} disabled={busy}
                onChange={(e) => setTargets((prev) => e.target.checked ? [...prev,a.id] : prev.filter((id) => id !== a.id))} />
              <span>{a.name} · {a.identifier}</span>
            </label>)}
            {button(t('apply','Apply'), () => void onSubmit({ kind:'reposts',targets }), !targets.length)}
          </>}
          {view === 'plugs' && <>
            <span className="px-2 text-xs opacity-70">{t('calendar_plugs_hint','Presets apply to the source posts of their own accounts only.')}</span>
            {sourceAccounts.map((a) => <AccountPlugs key={a.id} account={a} posts={posts.filter((p) => p.integration.id === a.id)}
              busy={busy} changes={changes} setChanges={setChanges} />)}
            {button(t('apply','Apply'), () => void onSubmit({ kind:'plugs',...toPatch(changes) }), !Object.keys(changes).length)}
          </>}
        </>}
        {busy && <span className="px-2 text-xs opacity-70">{t('calendar_bulk_working','Applying changes…')}</span>}
      </div>
    </div>, document.body);
}

export function calendarBulkItems(posts: BulkPost[], targetDay?: string) {
  const earliest = Math.min(...posts.map((p) => fromUtc(p.publishDate).valueOf()));
  const days = targetDay
    ? dayjs.utc(targetDay).diff(dayjs.utc(fromUtc(earliest).format('YYYY-MM-DD')), 'day') : 0;
  return posts.map((p) => ({
    id: p.id, expectedPublishDate: fromUtc(p.publishDate).toISOString(),
    ...(targetDay ? { date: fromUtc(p.publishDate).add(days, 'day').toISOString() } : {}),
  }));
}
