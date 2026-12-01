'use client';
import React, { useEffect, useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { fromUtc, newDayjs } from '@gitroom/frontend/components/layout/set.timezone';
import { useCalendar, CalendarCampaign, CalendarEvent } from './calendar.context';
import useSWR from 'swr';

type CampaignForm = Omit<CalendarCampaign, 'id'>;
type EventForm = Omit<CalendarEvent, 'id'>;
type CampaignPost = { id: string; state: string; publishDate: string; intervalInDays: number | null;
  content: string; integration: { name: string; providerIdentifier: string } };
type Detail = { campaign: CalendarCampaign; events: CalendarEvent[]; posts: CampaignPost[]; counts: Record<string, number> };
const emptyCampaign = (): CampaignForm => ({
  name: '', color: '#808080', description: '', instructions: '', startAt: null, endAt: null, status: 'planned',
  links: [], sequence: [{ offsetDays: -14, label: 'Teaser' }, { offsetDays: -5, label: 'Reminder' },
    { offsetDays: 0, label: 'Event day' }, { offsetDays: 2, label: 'Follow-up' }],
});
const emptyEvent = (campaignId: string): EventForm => ({
  title: '', campaignId: campaignId || null, startAt: newDayjs().add(1, 'day').startOf('hour').toISOString(),
  endAt: null, location: '', onlineUrl: null, registrationUrl: null, replayUrl: null,
});
const field = 'bg-newColColor border border-tableBorder rounded p-2 min-w-0';
const btn = 'bg-btnSimple rounded px-3 py-2 disabled:opacity-50';
const localDate = (value: string | null) => value ? fromUtc(value).format('YYYY-MM-DDTHH:mm') : '';
const iso = (value: string) => value ? newDayjs(value).toISOString() : null;
const dateLabel = (value: string) => fromUtc(value).format('ddd, DD MMM YYYY HH:mm');
const campaignPayload = (c: CalendarCampaign): CampaignForm => ({
  name: c.name, color: c.color, description: c.description, instructions: c.instructions,
  startAt: c.startAt, endAt: c.endAt, status: c.status, links: c.links, sequence: c.sequence,
});
const eventPayload = (e: CalendarEvent): EventForm => ({
  title: e.title, campaignId: e.campaignId, startAt: e.startAt, endAt: e.endAt,
  location: e.location, onlineUrl: e.onlineUrl, registrationUrl: e.registrationUrl, replayUrl: e.replayUrl,
});

export function CampaignSelector({ value, onChange, disabled }: {
  value: string; onChange: (id: string) => void; disabled?: boolean;
}) {
  const fetch = useFetch();
  const t = useT();
  const { data, error } = useSWR<CalendarCampaign[]>('/posts/campaigns', async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Could not load campaigns');
    return response.json();
  });
  return <select aria-label={t('campaign', 'Campaign')} className={field}
    value={value} onChange={e => onChange(e.target.value)} disabled={disabled || !data}>
    <option value="">{t('no_campaign', 'No campaign')}</option>
    {value === '__keep' && <option value="__keep">{t('keep_campaigns', 'Keep existing campaigns')}</option>}
    {error && <option disabled>{t('campaign_load_error', 'Could not load campaigns')}</option>}
    {(data || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
  </select>;
}

// These cards never enter the posting, selection or drag/drop pipelines.
export function CalendarEventCards({ day }: { day: string }) {
  const { campaignEvents, campaigns } = useCalendar();
  const events = campaignEvents.filter(e => {
    const start = fromUtc(e.startAt).format('YYYY-MM-DD');
    const end = fromUtc(e.endAt || e.startAt).format('YYYY-MM-DD');
    return start <= day && end >= day;
  });
  return <>{events.map(e => <div key={e.id} data-calendar-control
    title={dateLabel(e.startAt) + ' · ' + e.title}
    className="w-full min-w-0 text-start rounded border border-dashed border-tableBorder px-1 py-0.5 text-xs truncate"
    style={{ borderInlineStartColor: campaigns.find(c => c.id === e.campaignId)?.color || '#808080', borderInlineStartWidth: 3 }}>
    <span className="opacity-60">Event · </span>{e.title}
  </div>)}</>;
}

export function CampaignPanel() {
  const fetch = useFetch();
  const t = useT();
  const { campaigns, campaignEvents, campaignId, setCampaignId, integrations, reloadCampaigns, reloadCalendarView } = useCalendar();
  const [open, setOpen] = useState(false);
  const [rules,setRules] = useState<{id:string;name:string;providerIdentifier:string;defaultEvergreen:boolean}[]|null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [campaignEdit, setCampaignEdit] = useState<{ id?: string; form: CampaignForm } | null>(null);
  const [eventEdit, setEventEdit] = useState<{ id?: string; form: EventForm } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [shiftDays, setShiftDays] = useState(7);
  const [analyticsDays, setAnalyticsDays] = useState(30);
  const [analytics, setAnalytics] = useState<any>(null);
  const [sequence, setSequence] = useState<{ id: string; event: CalendarEvent; drafts: { label: string; date: string; offsetDays: number }[] } | null>(null);
  const [channels, setChannels] = useState<string[]>([]);

  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.message === 'string' ? data.message : 'Request failed');
    return data;
  };
  const refreshDetail = async (id: string) => {
    if (!id) { setDetail(null); return; }
    const data = await request('/posts/campaigns/' + encodeURIComponent(id));
    setDetail(data);
  };
  useEffect(() => {
    let active = true;
    setDetail(null); setAnalytics(null); setMessage(''); setSequence(null);
    if (!campaignId || !open) return;
    request('/posts/campaigns/' + encodeURIComponent(campaignId)).then(data => {
      if (active) setDetail(data);
    }).catch(e => { if (active) setMessage(e.message); });
    return () => { active = false; };
  }, [campaignId, open]);

  const perform = async (action: () => Promise<void>, refresh = true) => {
    if (busy) return;
    setBusy(true); setMessage('');
    try {
      await action();
      if (refresh) {
        reloadCampaigns(); reloadCalendarView();
        await refreshDetail(campaignId);
      }
    } catch (e) {
      setMessage((e as Error).message + ' — refresh before retrying.');
      reloadCampaigns(); reloadCalendarView();
      if (campaignId) await refreshDetail(campaignId).catch(() => {});
    } finally { setBusy(false); }
  };
  const setCampaignField = <K extends keyof CampaignForm>(key: K, value: CampaignForm[K]) =>
    setCampaignEdit(prev => prev ? { ...prev, form: { ...prev.form, [key]: value } } : null);
  const setEventField = <K extends keyof EventForm>(key: K, value: EventForm[K]) =>
    setEventEdit(prev => prev ? { ...prev, form: { ...prev.form, [key]: value } } : null);
  const eligible = (detail?.posts || []).filter(p =>
    ['QUEUE', 'DRAFT'].includes(p.state) && !p.intervalInDays && Date.parse(p.publishDate) > Date.now());
  const bulk = (kind: 'draft' | 'schedule' | 'reschedule', shiftMetadata = false) => perform(async () => {
    if (!detail) return;
    const items = eligible.filter(p => kind === 'draft' ? p.state === 'QUEUE' : kind === 'schedule' ? p.state === 'DRAFT' : true);
    if (!items.length && !shiftMetadata) throw new Error('No eligible future posts');
    if (kind === 'reschedule' && (!Number.isInteger(shiftDays) || !shiftDays || Math.abs(shiftDays) > 365))
      throw new Error('Choose a nonzero shift between -365 and 365 days');
    if (!window.confirm(kind === 'schedule' ? 'Schedule ' + items.length + ' draft posts for publication?' :
      kind === 'draft' ? 'Return ' + items.length + ' scheduled posts to draft?' :
      'Shift ' + items.length + ' future posts' + (shiftMetadata ? ', campaign dates and upcoming events' : '') + ' by ' + shiftDays + ' days? Published and recurring posts stay unchanged.')) return;
    const moves = items.map(p => ({ id: p.id, expectedPublishDate: fromUtc(p.publishDate).toISOString(),
      ...(kind === 'reschedule' ? { date: fromUtc(p.publishDate).add(shiftDays, 'day').toISOString() } : {}) }));
    if (moves.some(p => 'date' in p && Date.parse(p.date || '') <= Date.now())) throw new Error('Destination must be in the future');
    let done = 0, failed = 0, skipped = 0;
    for (let i = 0; i < moves.length; i += 100) {
      const result = await request('/posts/campaigns/' + detail.campaign.id + '/bulk', 'POST',
        { action: { kind }, posts: moves.slice(i, i + 100) });
      if (kind === 'reschedule') {
        done += (result.moved || []).length;
        if (result.uncertain || result.notAttempted?.length) throw new Error('Only ' + done + ' moves confirmed');
      } else {
        done += (result.changed || []).length; failed += (result.failed || []).length; skipped += (result.skipped || []).length;
        if (failed) break;
      }
    }
    if (shiftMetadata) {
      if (done !== items.length || failed || skipped) throw new Error('Post moves incomplete; campaign dates were not shifted');
      const shift = (date: string | null) => date ? fromUtc(date).add(shiftDays, 'day').toISOString() : null;
      // Metadata is changed only after every post move was confirmed. API calls are not atomic.
      const upcoming = detail.events.filter(e => Date.parse(e.startAt) > Date.now());
      const campaign = campaignPayload(detail.campaign);
      await request('/posts/campaigns/' + detail.campaign.id, 'PUT', { ...campaign, startAt: shift(campaign.startAt), endAt: shift(campaign.endAt) });
      for (const event of upcoming) {
        await request('/posts/events/' + event.id, 'PUT', { ...eventPayload(event), startAt: shift(event.startAt), endAt: shift(event.endAt) });
      }
    }
    setMessage('Updated: ' + done + ' · Skipped: ' + skipped + ' · Failed: ' + failed);
  });
  const insertDrafts = () => perform(async () => {
    const postIds = eligible.filter(p=>p.state==='DRAFT').map(p=>p.id);
    const plan = await request('/posts/evergreen/preview','POST',{postIds});
    if (!window.confirm('Schedule '+postIds.length+' campaign drafts and shift '+plan.changes.filter((c:any)=>c.kind==='shift').length+' evergreen posts?\n'+plan.changes.map((c:any)=>c.kind+' '+c.id+': '+dateLabel(c.expectedPublishDate)+' → '+dateLabel(c.date)).join('\n'))) return;
    const result = await request('/posts/evergreen/apply','POST',{postIds,changes:plan.changes});
    setMessage(result.workflowFailed?.length ? 'Dates saved; workflow restart failed: '+result.workflowFailed.join(', ') : 'Evergreen queue updated.');
  });
  const selected = campaigns.find(c => c.id === campaignId);
  const events = detail?.events || campaignEvents;
  const timeline = [
    ...(detail?.posts || []).map(p => ({ type: 'post' as const, date: p.publishDate, row: p })),
    ...events.map(e => ({ type: 'event' as const, date: e.startAt, row: e })),
  ].sort((a,b) => Date.parse(a.date) - Date.parse(b.date));
  return <section className="shrink-0 flex flex-col gap-2 p-2 border-b border-tableBorder">
    <div className="flex flex-wrap gap-2 items-center">
      <select aria-label="Filter by campaign" className={field} value={campaignId} disabled={busy}
        onChange={e => { setCampaignId(e.target.value); setCampaignEdit(null); setEventEdit(null); }}>
        <option value="">{t('all_campaigns','All campaigns')}</option>
        {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <button type="button" className={btn} disabled={busy} onClick={()=>void perform(async()=>{setRules(rules?null:await request('/posts/evergreen/rules'));},false)}>Scheduling defaults</button>
      <button type="button" className={btn} onClick={() => setOpen(v => !v)}>{open ? 'Close campaigns' : 'Campaigns & events'}</button>
      <button type="button" className={btn} disabled={busy} onClick={() => { setOpen(true); setEventEdit({ form: emptyEvent(campaignId) }); setCampaignEdit(null); }}>+ Event</button>
    </div>
    {rules && <div className="flex flex-col gap-2 p-2 max-h-60 overflow-auto">{rules.map(a=><label key={a.id} className="flex gap-2 items-center">{a.name} · {a.providerIdentifier}
      <select className={field} disabled={busy} value={a.defaultEvergreen?'evergreen':'fixed'} onChange={e=>{const evergreen=e.target.value==='evergreen';void perform(async()=>{await request('/posts/evergreen/rules/'+a.id,'PUT',{evergreen});setRules(old=>old?.map(x=>x.id===a.id?{...x,defaultEvergreen:evergreen}:x)||null);},false);}}>
      <option value="fixed">Fixed</option><option value="evergreen">Evergreen</option></select></label>)}</div>}
    {open && <div className="max-h-[55vh] overflow-auto flex flex-col gap-3 p-2">
      <div className="flex gap-2 flex-wrap">
        <button type="button" className={btn} disabled={busy} onClick={() => { setCampaignEdit({ form: emptyCampaign() }); setEventEdit(null); }}>+ Campaign</button>
        {selected && <>
          <button type="button" className={btn} disabled={busy} onClick={() => { setCampaignEdit({ id: selected.id, form: campaignPayload(selected) }); setEventEdit(null); }}>Edit campaign</button>
          <button type="button" className={btn} disabled={busy} onClick={() => { setCampaignEdit({ form: { ...campaignPayload(selected), name: selected.name + ' copy', startAt: null, endAt: null, status: 'planned' } }); setEventEdit(null); }}>Use as template</button>
          <button type="button" className={btn} disabled={busy} onClick={() => { if (window.confirm('Delete campaign metadata? Posts and events will not be deleted.')) void perform(async () => {
            await request('/posts/campaigns/' + selected.id, 'DELETE'); setCampaignId(''); setDetail(null); reloadCampaigns(); reloadCalendarView();
          }, false); }}>Delete campaign</button>
        </>}
      </div>
      {campaignEdit && <form className="flex flex-col gap-2 border border-tableBorder rounded p-3" onSubmit={e => { e.preventDefault(); void perform(async () => {
        const saved = await request('/posts/campaigns' + (campaignEdit.id ? '/' + campaignEdit.id : ''), campaignEdit.id ? 'PUT' : 'POST', campaignEdit.form);
        setCampaignEdit(null); setCampaignId(saved.id); reloadCampaigns(); reloadCalendarView(); await refreshDetail(saved.id);
      }, false); }}>
        <label>Name <input required className={field} value={campaignEdit.form.name} onChange={e => setCampaignField('name', e.target.value)} /></label>
        <label>Color <input type="color" value={campaignEdit.form.color} onChange={e => setCampaignField('color', e.target.value)} /></label>
        <label>Status <select className={field} value={campaignEdit.form.status} onChange={e => setCampaignField('status', e.target.value as CampaignForm['status'])}>
          <option value="planned">Planned</option><option value="active">Active</option><option value="done">Done</option>
        </select></label>
        <label>Start <input type="datetime-local" className={field} value={localDate(campaignEdit.form.startAt)} onChange={e => setCampaignField('startAt', iso(e.target.value))} /></label>
        <label>End <input type="datetime-local" className={field} value={localDate(campaignEdit.form.endAt)} onChange={e => setCampaignField('endAt', iso(e.target.value))} /></label>
        <label className="flex flex-col">Description <textarea className={field} value={campaignEdit.form.description} onChange={e => setCampaignField('description', e.target.value)} /></label>
        <label className="flex flex-col">Agent instructions (audience, goals, voice) <textarea className={field} value={campaignEdit.form.instructions} onChange={e => setCampaignField('instructions', e.target.value)} /></label>
        <div>Links {campaignEdit.form.links.map((link, index) => <div key={index} className="flex flex-wrap gap-2">
          <input required placeholder="Label" className={field} value={link.label} onChange={e => setCampaignField('links', campaignEdit.form.links.map((l,i) => i === index ? {...l,label:e.target.value} : l))} />
          <input required type="url" placeholder="https://" className={field} value={link.url} onChange={e => setCampaignField('links', campaignEdit.form.links.map((l,i) => i === index ? {...l,url:e.target.value} : l))} />
          <button type="button" onClick={() => setCampaignField('links', campaignEdit.form.links.filter((_,i) => i !== index))}>Remove</button>
        </div>)} <button type="button" className={btn} onClick={() => setCampaignField('links', [...campaignEdit.form.links, { label:'', url:'' }])}>+ Link</button></div>
        <div>Sequence template (day offset and draft label)
          {campaignEdit.form.sequence.map((entry,index) => <div key={index} className="flex flex-wrap gap-2">
            <input required type="number" min={-365} max={365} className={field + ' w-24'} value={entry.offsetDays}
              onChange={e => setCampaignField('sequence', campaignEdit.form.sequence.map((v,i) => i === index ? {...v,offsetDays:Number(e.target.value)} : v))} />
            <input required className={field} value={entry.label} onChange={e => setCampaignField('sequence', campaignEdit.form.sequence.map((v,i) => i === index ? {...v,label:e.target.value} : v))} />
            <button type="button" onClick={() => setCampaignField('sequence', campaignEdit.form.sequence.filter((_,i) => i !== index))}>Remove</button>
          </div>)}
          <button type="button" className={btn} onClick={() => setCampaignField('sequence', [...campaignEdit.form.sequence, { offsetDays: 0, label: '' }])}>+ Step</button>
        </div>
        <div className="flex gap-2"><button type="submit" className={btn} disabled={busy}>Save</button><button type="button" onClick={() => setCampaignEdit(null)}>Cancel</button></div>
      </form>}
      {eventEdit && <form className="flex flex-col gap-2 border border-tableBorder rounded p-3" onSubmit={e => { e.preventDefault(); void perform(async () => {
        await request('/posts/events' + (eventEdit.id ? '/' + eventEdit.id : ''), eventEdit.id ? 'PUT' : 'POST', eventEdit.form); setEventEdit(null);
      }); }}>
        <label>Title <input required className={field} value={eventEdit.form.title} onChange={e => setEventField('title', e.target.value)} /></label>
        <label>Campaign <CampaignSelector value={eventEdit.form.campaignId || ''} onChange={id => setEventField('campaignId', id || null)} /></label>
        <label>Start <input required type="datetime-local" className={field} value={localDate(eventEdit.form.startAt)} onChange={e => setEventField('startAt', iso(e.target.value) || '')} /></label>
        <label>End <input type="datetime-local" className={field} value={localDate(eventEdit.form.endAt)} onChange={e => setEventField('endAt', iso(e.target.value))} /></label>
        <label>Location <input className={field} value={eventEdit.form.location} onChange={e => setEventField('location', e.target.value)} /></label>
        {(['onlineUrl','registrationUrl','replayUrl'] as const).map(key => <label key={key}>{key} <input type="url" className={field} value={eventEdit.form[key] || ''} onChange={e => setEventField(key, e.target.value || null)} /></label>)}
        <div className="flex gap-2"><button type="submit" disabled={busy} className={btn}>Save event</button><button type="button" onClick={() => setEventEdit(null)}>Cancel</button></div>
      </form>}
      {detail && <div className="flex flex-col gap-2">
        <div className="font-semibold">{detail.campaign.name} · {detail.posts.length} posts</div>
        <div className="text-sm">{Object.entries(detail.counts).map(([state,count]) => state + ': ' + count).join(' · ')}</div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btn} disabled={busy || !eligible.some(p => p.state === 'DRAFT')} onClick={() => void insertDrafts()}>Insert & shift evergreen</button>
          <button type="button" className={btn} disabled={busy || !eligible.some(p => p.state === 'DRAFT')} onClick={() => void bulk('schedule')}>Bulk schedule</button>
          <button type="button" className={btn} disabled={busy || !eligible.some(p => p.state === 'QUEUE')} onClick={() => void bulk('draft')}>Bulk draft</button>
          <input aria-label="Shift days" type="number" min={-365} max={365} className={field + ' w-24'} value={shiftDays} onChange={e => setShiftDays(Number(e.target.value))} />
          <button type="button" className={btn} disabled={busy || !eligible.length} onClick={() => void bulk('reschedule')}>Shift future posts (days)</button>
          <button type="button" className={btn} disabled={busy} onClick={() => void bulk('reschedule', true)}>Shift campaign and upcoming events</button>
        </div>
        <div className="flex gap-2 items-center">
          <select className={field} value={analyticsDays} onChange={e => setAnalyticsDays(Number(e.target.value))}>{[7,30,90].map(d => <option key={d} value={d}>{d} days</option>)}</select>
          <button type="button" className={btn} disabled={busy} onClick={() => void perform(async () => {
            setAnalytics(await request('/posts/campaigns/' + detail.campaign.id + '/analytics?days=' + analyticsDays));
          }, false)}>Load analytics</button>
        </div>
        {analytics && <div className="text-sm">
          Coverage: {analytics.measuredPosts}/{analytics.publishedPosts} published posts{analytics.partial ? ' (partial)' : ''}
          <div className="flex flex-wrap gap-2">{(analytics.metrics || []).map((m:any) => <div key={m.platform+':'+m.label} className="border border-tableBorder rounded p-2">{m.platform} · {m.label}: {m.total.toLocaleString()} ({m.measuredPosts})</div>)}</div>
        </div>}
      </div>}
      <div className="flex flex-col gap-1">
        {timeline.map(item => item.type === 'post' ? <div key={'p'+item.row.id} className="text-sm p-2 border border-tableBorder rounded">
          {dateLabel(item.date)} · {item.row.integration.name} · {item.row.state}
          <div className="truncate">{item.row.content.replace(/<[^>]*>/g, ' ')}</div>
        </div> : <div key={'e'+item.row.id} className="border border-dashed border-tableBorder rounded p-2 flex flex-wrap items-center gap-2">
          <span className="flex-1">Event · {dateLabel(item.date)} · {item.row.title}</span>
          <button type="button" className={btn} disabled={busy} onClick={() => { setEventEdit({ id: item.row.id, form: eventPayload(item.row) }); setCampaignEdit(null); }}>Edit</button>
          {item.row.campaignId && <button type="button" className={btn} disabled={busy} onClick={() => void perform(async () => {
            const plan = await request('/posts/events/' + item.row.id + '/sequence');
            setSequence({ id: item.row.id, event: plan.event, drafts: plan.drafts }); setChannels([]);
          }, false)}>Generate post sequence</button>}
          <button type="button" className={btn} disabled={busy} onClick={() => { if (window.confirm('Delete this event? Existing posts will remain.')) void perform(async () => { await request('/posts/events/' + item.row.id, 'DELETE'); }); }}>Delete</button>
        </div>)}
      </div>
      {sequence && <div className="border border-tableBorder rounded p-3 flex flex-col gap-2">
        <strong>Draft sequence preview · {sequence.event.title}</strong>
        {sequence.drafts.map((d,i) => <div key={i} className="text-sm">{dateLabel(d.date)} · {d.label}{Date.parse(d.date) <= Date.now() ? ' (past — skipped)' : ''}</div>)}
        {integrations.filter(i => !i.disabled && !i.inBetweenSteps).map(i => <label key={i.id} className="flex gap-2 items-center">
          <input type="checkbox" checked={channels.includes(i.id)} onChange={e => setChannels(prev => e.target.checked ? [...prev,i.id] : prev.filter(id => id !== i.id))} />{i.name}
        </label>)}
        <div className="flex gap-2"><button type="button" className={btn} disabled={busy || !channels.length} onClick={() => {
          if (!window.confirm('Create editable drafts only? No post will be published.')) return;
          void perform(async () => {
            const result = await request('/posts/events/' + sequence.id + '/sequence', 'POST', { integrationIds: channels, expectedStartAt: sequence.event.startAt });
            setMessage('Created: ' + result.created.length + ' · Existing: ' + result.skipped.length + (result.uncertain ? ' · Uncertain, reload before retrying' : ''));
            setSequence(null);
          });
        }}>Create drafts</button><button type="button" onClick={() => setSequence(null)}>Cancel</button></div>
      </div>}
      {message && <div role="status" className="text-sm">{message}</div>}
    </div>}
  </section>;
}
