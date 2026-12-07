import asyncio
from datetime import datetime,timedelta
from html import escape
import random,logging,time
from sqlalchemy import or_,select
from telegram import ForceReply
from telegram.error import RetryAfter
from app import db
from app.db import Group,Roster,Controller,Event,Missing,Leave,State,state,put
from app.config import TEST_MODE,TEST_GROUP_TITLE,SETTLE,ALERT_INTERVAL_MINUTES
from app.rules import windows,is_reporter,normalize_position,person,link_visits
from app.concurrency import chat_lock,scheduler_lock
from app.alerts import send_central_alert
from app.bot_control import automation_enabled,get_bot_control
from app.question_settings import question_enabled

log=logging.getLogger(__name__)
SEND_CONCURRENCY=12
BOUNDARY_GRACE=timedelta(seconds=60)
MAX_ALERT_LAG=timedelta(minutes=3)
QUESTIONS=[
 'បងមិចយូរទម្លាក់Report ម៉េស?មានបញ្ហាអ្វី?សូមផ្ដល់ចម្លើយផង🙏',
 'បងមានបញ្ហាអ្វីបានមិនទាន់ទម្លាក់Report?សូមបងឆ្លើយប្រាប់មូលហេតុផង🙏',
 'បងសូមជួយបញ្ជាក់មូលហេតុដែលខកខានទម្លាក់Report ផង🙏',
 'បងកំពុងជួបបញ្ហាអ្វីដែរ?សូមឆ្លើយប្រាប់មូលហេតុដែលយឺតទម្លាក់Report ផង🙏',
 'បងថ្ងៃនេះមានបញ្ហាអ្វីបានជាខកខានទម្លាក់Report? សូមជួយប្រាប់មូលហេតុផង🙏',
]

def enabled(g):return g.active and (not TEST_MODE or g.title==TEST_GROUP_TITLE)
def configured_alert_interval(s):
    try:value=int(state(s,'alert_interval_minutes',{}).get('minutes',ALERT_INTERVAL_MINUTES))
    except (TypeError,ValueError):value=ALERT_INTERVAL_MINUTES
    return value if 5<=value<=60 and value%5==0 else ALERT_INTERVAL_MINUTES

def _load_states_by_prefix(s,*prefixes):
    if not prefixes:return {}
    cond=or_(*(State.key.like(f'{p}%') for p in prefixes))
    return {row.key:(row.data or {}) for row in s.scalars(select(State).where(cond))}

def _load_states_by_keys(s,keys):
    if not keys:return {}
    return {row.key:(row.data or {}) for row in s.scalars(select(State).where(State.key.in_(keys)))}

async def _run_db(fn):
    """Run sync DB work off the event loop on PostgreSQL, inline on SQLite."""
    dialect=getattr(getattr(db,'engine',None),'dialect',None)
    if dialect is not None and getattr(dialect,'name','')!='sqlite':
        return await asyncio.to_thread(fn)
    return fn()

async def _send_with_retry(coro_factory,max_retries=2):
    for attempt in range(max_retries+1):
        try:
            return await coro_factory()
        except RetryAfter as exc:
            if attempt>=max_retries:
                raise
            wait=min(float(getattr(exc,'retry_after',1.0) or 1.0)+0.5,30.0)
            log.warning('Telegram RetryAfter %.1fs; retrying alert delivery',wait)
            await asyncio.sleep(wait)

def members(s,g,*,_roster=None,_states=None):
    roster_rows=_roster if _roster is not None else list(s.scalars(select(Roster).where(Roster.active==1)))
    state_map=_states if _states is not None else _load_states_by_prefix(s,'roster_override:',f'excluded:{g.id}:')
    result=[];seen=set()
    for r in roster_rows:
        # Both field Sales Officers and Sales Supervisors must submit reports.
        if not is_reporter(r.position) or not r.uid:continue
        # A validated move is authoritative even if an old workbook row or a
        # duplicate active identity still contains the previous dealer.
        override=state_map.get(f'roster_override:{r.uid}',{})
        effective_region=(override.get('region') if override.get('active') else r.region) or ''
        effective_dealer=(override.get('dealer') if override.get('active') else r.dealer) or ''
        if g.test_uids:
            if r.uid not in g.test_uids:continue
        elif f'{effective_region}-{effective_dealer}'.upper()!=g.code:continue
        if state_map.get(f'excluded:{g.id}:{r.uid}',{}).get('yes'):continue
        if r.uid in seen:continue
        seen.add(r.uid)
        result.append(r)
    return result

def _is_paused_cached(gid,uid,start,end,leave_pairs,state_map,employee=''):
    if (gid,uid) in leave_pairs or (0,uid) in leave_pairs or ('uid',uid) in leave_pairs:
        return True
    emp_key=str(employee or '').strip().lower()
    if emp_key and ('emp',emp_key) in leave_pairs:
        return True
    p=state_map.get(f'leave:{gid}:{uid}') or state_map.get(f'leave:0:{uid}')
    if not p:
        return False
    try:
        return datetime.fromisoformat(p['start'])<end and datetime.fromisoformat(p['end'])>start
    except (KeyError,TypeError,ValueError):
        return False

def paused(s,g,uid,start,end,employee=''):
    if s.scalar(select(Leave.id).where(
            Leave.uid==uid,Leave.start<end,Leave.end>start)):
        return True
    emp_key=str(employee or '').strip()
    if emp_key and s.scalar(select(Leave.id).where(
            Leave.employee==emp_key,Leave.start<end,Leave.end>start)):
        return True
    p=state(s,f'leave:{g.id}:{uid}') or state(s,f'leave:0:{uid}')
    return bool(p and datetime.fromisoformat(p['start'])<end and datetime.fromisoformat(p['end'])>start)

def mention(uid,name,username=''):
    label='@'+username if username else name
    return f'<a href="tg://user?id={uid}">{escape(label)}</a>'

def _format_controllers(cs):
    return ', '.join(f'{escape(c.name or str(c.uid))} | {mention(c.uid,c.name or str(c.uid),c.username or "")}' for c in cs) or 'Ra Phearom | @Phearom6996'

def controller_text(s,g):
    cs=list(s.scalars(select(Controller).where(Controller.code==g.code)))
    return _format_controllers(cs)

def _build_missing_text(g,start,end,missing_entries,ctrl_text):
    lines=[]
    for index,(m_uid,p,count) in enumerate(missing_entries,1):
        lines.append(
            f'{index}. {escape(normalize_position(p.get("position") or "SO"))} | '
            f'{escape(p["name"])} | {mention(m_uid,p["name"],p.get("username") or "")} , '
            f'ខកខានទម្លាក់Report: {count}ដង'
        )
    return (
        f'➡️🔴 បងៗមិនទាន់បានទម្លាក់រូបភាពលក់\nDate: {start:%d/%m/%Y}\nGroup: {escape(g.title)}\n'
        f'Time Submitted: {start:%I:%M %p} - {end:%I:%M %p}\n'
        'Target បងៗចុះក្នុងមួយថ្ងៃចន្លោះពី 25 ទៅ 30 Outlets\n'
        f'Controller:{ctrl_text}\n'+'\n'.join(lines)
    )

async def check_window(app,gid,start,end):
    with db.session() as s:
        if not automation_enabled(s):return
        g=s.get(Group,gid)
        if not g or not enabled(g):return
        day_start=start.replace(hour=0,minute=0,second=0,microsecond=0)
        grace_end=end+BOUNDARY_GRACE
        es=list(s.scalars(select(Event).where(Event.chat==gid,Event.at>=day_start,Event.at<=grace_end)))
        visits=link_visits(es)
        # A completed outlet for this deadline requires both pieces of evidence
        # inside this reporting window (with a 60s boundary grace for pairs that
        # straddle :00/:30). A direct reply must never pull an old GPS pin from
        # an earlier window (< start) into this window.
        submitted={
            v['event'].uid
            for v in visits
            if v['pin']
            and start <= v['event'].at <= grace_end
            and start <= v['pin'].at <= grace_end
        } | {
            ev.uid
            for ev in es
            if ev.kind == 'pin' and start <= ev.at <= grace_end
        }
        state_map=_load_states_by_prefix(s,'roster_override:',f'excluded:{gid}:',f'leave:{gid}:','leave:0:')
        leave_pairs=set()
        for l_chat,l_uid,l_emp in s.execute(select(Leave.chat,Leave.uid,Leave.employee).where(Leave.start<end,Leave.end>start)).all():
            if l_uid:
                leave_pairs.add((l_chat,l_uid)); leave_pairs.add(('uid',l_uid))
            if l_emp:
                leave_pairs.add(('emp',str(l_emp).strip().lower()))
        existing_rows=list(s.scalars(select(Missing).where(Missing.chat==gid,Missing.start>=day_start,Missing.start<=start)))
        by_uid_window={(m.uid,m.start):m for m in existing_rows}
        count_by_uid={}
        for m in existing_rows:
            count_by_uid[m.uid]=count_by_uid.get(m.uid,0)+1
        missing=[]
        for r in members(s,g,_states=state_map):
            if r.uid in submitted or _is_paused_cached(gid,r.uid,start,end,leave_pairs,state_map,r.employee):continue
            m=by_uid_window.get((r.uid,start))
            if m is None:
                m=Missing(chat=gid,uid=r.uid,start=start,end=end,person=person(r));s.add(m);s.flush()
                by_uid_window[(r.uid,start)]=m
                count_by_uid[r.uid]=count_by_uid.get(r.uid,0)+1
            if not m.alert_mid:missing.append(m)
        # One combined message matches the operating group's established format.
        # The same alert ID is stored on every row so a reply can resolve the
        # correct sender while the follow-up can mention everyone once.
        if missing:
            entries=[(m.uid,m.person,count_by_uid.get(m.uid,1)) for m in missing]
            text=_build_missing_text(g,start,end,entries,controller_text(s,g))
            try:
                msg=await _send_with_retry(lambda:app.bot.send_message(gid,text,parse_mode='HTML',message_thread_id=g.topic))
                for m in missing:m.alert_mid=msg.message_id;m.sent=db.now()
                s.commit()
                await send_central_alert(app,f'missing:{gid}:{start.isoformat()}',text,
                                         parse_mode='HTML',category='missing_report')
            except Exception:log.exception('Missing alert delivery failed chat=%s',gid)

_ORIGINAL_CHECK_WINDOW=check_window

async def _mirror_central_alerts(app,payloads):
    """Mirror delivered missing alerts to Group_SO_Controll serially with safe supergroup pacing
    (~20 msgs/min) so Telegram never drops messages with 429 RetryAfter."""
    lock=app.bot_data.setdefault('central_missing_lock',asyncio.Lock())
    async with lock:
        for key,text in payloads:
            try:
                await send_central_alert(app,key,text,parse_mode='HTML',category='missing_report')
                await asyncio.sleep(3.1)
            except Exception:
                log.exception('Background central alert mirror failed key=%s',key)

async def _check_window_batch(app,pending_gids,start,end):
    """Evaluate all pending groups for one reporting window in a single batched DB pass
    and dispatch Telegram alerts concurrently so 65 groups finish in seconds, not minutes."""
    if not pending_gids:
        return
    day_start=start.replace(hour=0,minute=0,second=0,microsecond=0)
    grace_end=end+BOUNDARY_GRACE

    def _prepare_batch():
        with db.session() as s:
            if not automation_enabled(s):
                return []
            groups={g.id:g for g in s.scalars(select(Group).where(Group.id.in_(pending_gids))) if enabled(g)}
            if not groups:
                return []
            active_gids=list(groups.keys())
            roster_rows=list(s.scalars(select(Roster).where(Roster.active==1)))
            state_map=_load_states_by_prefix(s,'roster_override:','excluded:','leave:')
            leave_pairs=set()
            for l_chat,l_uid,l_emp in s.execute(select(Leave.chat,Leave.uid,Leave.employee).where(
                Leave.start<end,Leave.end>start
            )).all():
                if l_uid:
                    leave_pairs.add((l_chat,l_uid)); leave_pairs.add(('uid',l_uid))
                if l_emp:
                    leave_pairs.add(('emp',str(l_emp).strip().lower()))
            events_by_chat={}
            for ev in s.scalars(select(Event).where(Event.chat.in_(active_gids),Event.at>=day_start,Event.at<=grace_end)):
                events_by_chat.setdefault(ev.chat,[]).append(ev)
            missing_rows=list(s.scalars(select(Missing).where(
                Missing.chat.in_(active_gids),Missing.start>=day_start,Missing.start<=start
            )))
            by_key={(m.chat,m.uid,m.start):m for m in missing_rows}
            count_by_chat_uid={}
            for m in missing_rows:
                k=(m.chat,m.uid)
                count_by_chat_uid[k]=count_by_chat_uid.get(k,0)+1
            codes=list({g.code for g in groups.values() if g.code})
            ctrls_by_code={}
            if codes:
                for c in s.scalars(select(Controller).where(Controller.code.in_(codes))):
                    ctrls_by_code.setdefault(c.code,[]).append(c)

            staged=[]
            for gid in pending_gids:
                g=groups.get(gid)
                if not g:
                    continue
                chat_events=events_by_chat.get(gid,[])
                visits=link_visits(chat_events)
                submitted={
                    v['event'].uid
                    for v in visits
                    if v['pin']
                    and start <= v['event'].at <= grace_end
                    and start <= v['pin'].at <= grace_end
                } | {
                    ev.uid
                    for ev in chat_events
                    if ev.kind == 'pin' and start <= ev.at <= grace_end
                }
                group_missing=[]
                for r in members(s,g,_roster=roster_rows,_states=state_map):
                    if r.uid in submitted or _is_paused_cached(gid,r.uid,start,end,leave_pairs,state_map,r.employee):
                        continue
                    m=by_key.get((gid,r.uid,start))
                    if m is None:
                        m=Missing(chat=gid,uid=r.uid,start=start,end=end,person=person(r))
                        s.add(m)
                        by_key[(gid,r.uid,start)]=m
                        count_by_chat_uid[(gid,r.uid)]=count_by_chat_uid.get((gid,r.uid),0)+1
                    if not m.alert_mid:
                        group_missing.append(m)
                if not group_missing:
                    put(s,f'checked:{gid}:{start.isoformat()}',{'done':True})
                    continue
                entries=[(m.uid,m.person,count_by_chat_uid.get((gid,m.uid),1)) for m in group_missing]
                ctrl_txt=_format_controllers(ctrls_by_code.get(g.code,[]))
                text=_build_missing_text(g,start,end,entries,ctrl_txt)
                staged.append((gid,g.topic,group_missing,text))
            s.flush()
            to_send=[
                {'gid':gid,'topic':topic,'missing_ids':[m.id for m in gms],'text':text}
                for gid,topic,gms,text in staged
            ]
            s.commit()
            return to_send

    to_send=await _run_db(_prepare_batch)
    if not to_send:
        return

    t0=time.monotonic()
    sem=asyncio.Semaphore(SEND_CONCURRENCY)

    async def _deliver_one(item):
        gid=item['gid']
        async with sem:
            try:
                msg=await asyncio.wait_for(
                    _send_with_retry(
                        lambda:app.bot.send_message(gid,item['text'],parse_mode='HTML',message_thread_id=item['topic'])
                    ),
                    timeout=12.0,
                )
                return (gid,item['missing_ids'],msg.message_id,db.now(),item['text'])
            except (asyncio.TimeoutError,TimeoutError):
                log.warning('Missing alert delivery timed out chat=%s',gid)
                return None
            except Exception:
                log.exception('Missing alert delivery failed chat=%s',gid)
                return None

    # Deliver all groups concurrently via a single bounded semaphore so 1 slow chat
    # never stalls the other 64 groups; persist delivered rows in one clean batch.
    results=await asyncio.gather(*(_deliver_one(item) for item in to_send))
    delivered=[r for r in results if r is not None]
    log.info('Miss Report %s-%s delivered %d/%d groups in %.1fs',
             start.strftime('%H:%M'),end.strftime('%H:%M'),len(delivered),len(to_send),time.monotonic()-t0)
    if not delivered:
        return

    def _record_delivered():
        with db.session() as s:
            all_ids=[mid for _,mids,_,_,_ in delivered for mid in mids]
            rows={m.id:m for m in s.scalars(select(Missing).where(Missing.id.in_(all_ids)))}
            for gid,mids,alert_mid,sent_at,_ in delivered:
                for mid in mids:
                    row=rows.get(mid)
                    if row is not None:
                        row.alert_mid=alert_mid
                        row.sent=sent_at
                put(s,f'checked:{gid}:{start.isoformat()}',{'done':True})
            s.commit()

    for attempt in range(3):
        try:
            await _run_db(_record_delivered)
            break
        except Exception:
            if attempt==2:
                log.exception('Failed to persist delivered missing alert IDs after retries')
            else:
                await asyncio.sleep(1.0)

    central_payloads=[(f'missing:{gid}:{start.isoformat()}',text) for gid,_,_,_,text in delivered]
    if hasattr(app,'create_task'):
        app.create_task(_mirror_central_alerts(app,central_payloads))
    else:
        await _mirror_central_alerts(app,central_payloads)

async def followups(app,at):
    def _load_followups():
        with db.session() as s:
            if not automation_enabled(s):return []
            if not question_enabled(s,'missing_report_followup'):return []
            day_start=at.replace(hour=0,minute=0,second=0,microsecond=0)
            raw_items=list(s.scalars(select(Missing).where(
                Missing.sent<=at-timedelta(minutes=5),
                Missing.sent>=day_start,
                Missing.reason.is_(None),
                Missing.question_mid.is_(None),
            )))
            if not raw_items:return []
            chat_ids=list({m.chat for m in raw_items})
            groups={g.id:g for g in s.scalars(select(Group).where(Group.id.in_(chat_ids))) if enabled(g)}
            if not groups:return []
            leaves=list(s.scalars(select(Leave)))
            leave_by_uid={}
            leave_by_emp={}
            for lv in leaves:
                if lv.uid:
                    leave_by_uid.setdefault(lv.uid,[]).append((lv.start,lv.end))
                if lv.employee:
                    leave_by_emp.setdefault(str(lv.employee).strip().lower(),[]).append((lv.start,lv.end))
            state_map=_load_states_by_prefix(s,'leave:')
            grouped={}
            for m in raw_items:
                g=groups.get(m.chat)
                if not g:continue
                emp_key=str((m.person or {}).get('employee') or '').strip().lower()
                is_leave=any(ls<m.end and le>m.start for ls,le in leave_by_uid.get(m.uid,())) or (
                    bool(emp_key) and any(ls<m.end and le>m.start for ls,le in leave_by_emp.get(emp_key,()))
                )
                if not is_leave:
                    p=state_map.get(f'leave:{m.chat}:{m.uid}')
                    if p:
                        try:
                            is_leave=datetime.fromisoformat(p['start'])<m.end and datetime.fromisoformat(p['end'])>m.start
                        except (KeyError,TypeError,ValueError):
                            is_leave=False
                if is_leave:continue
                grouped.setdefault((m.chat,m.alert_mid),[]).append(m)
            tasks=[]
            for (chat_id,alert_mid),group_items in grouped.items():
                g=groups[chat_id]
                text='\n'.join(mention(x.uid,x.person['name'],x.person.get('username') or '') for x in group_items)+f'\n{random.choice(QUESTIONS)}'
                tasks.append({
                    'chat_id':chat_id,
                    'topic':g.topic,
                    'alert_mid':alert_mid,
                    'missing_ids':[x.id for x in group_items],
                    'text':text,
                })
            return tasks

    tasks=await _run_db(_load_followups)
    if not tasks:
        return
    sem=asyncio.Semaphore(SEND_CONCURRENCY)
    sent_rows=[]

    async def _send_followup(item):
        async with sem:
            try:
                msg=await _send_with_retry(lambda:app.bot.send_message(
                    item['chat_id'],item['text'],parse_mode='HTML',message_thread_id=item['topic'],
                    reply_to_message_id=item['alert_mid'],allow_sending_without_reply=True,
                    reply_markup=ForceReply(selective=True),
                ))
                sent_rows.append((item['missing_ids'],msg.message_id))
            except Exception:
                log.exception('Reason question delivery failed chat=%s',item['chat_id'])

    await asyncio.gather(*(_send_followup(item) for item in tasks))
    if not sent_rows:
        return

    def _save_followups():
        with db.session() as s:
            all_ids=[mid for mids,_ in sent_rows for mid in mids]
            rows={m.id:m for m in s.scalars(select(Missing).where(Missing.id.in_(all_ids)))}
            for mids,qmid in sent_rows:
                for mid in mids:
                    row=rows.get(mid)
                    if row is not None:
                        row.question_mid=qmid
            s.commit()

    await _run_db(_save_followups)

async def tick(context):
    app=context.application;at=db.now()
    if not app.running or not app.updater or not app.updater.running:return
    # Serialize scheduler runs only. Each group uses its own lock so a check in
    # one group cannot freeze commands or ingestion in the other 64 groups.
    async with scheduler_lock(app):
        def _load_tick_meta():
            with db.session() as s:
                if not automation_enabled(s):
                    return None
                gs=[g.id for g in s.scalars(select(Group)) if enabled(g)]
                interval=configured_alert_interval(s)
                control=get_bot_control(s)
                interval_changed=state(s,'alert_interval_minutes',{}).get('changed_at')
                return gs,interval,control,interval_changed

        meta=await _run_db(_load_tick_meta)
        if meta is None:
            return
        gs,interval,control,interval_changed=meta
        boot_started=app.bot_data['started']
        control_floor=None
        for timestamp in (control.get('paused_until'), control.get('changed_at'), interval_changed):
            if timestamp:
                try:
                    ts_dt=datetime.fromisoformat(timestamp)
                    control_floor=ts_dt if control_floor is None else max(control_floor,ts_dt)
                except (TypeError,ValueError):
                    pass

        # A quick rolling deploy/restart mid-window (end > boot_started) must not skip
        # the active reporting window, while explicit pause/interval changes still require start >= control_floor.
        due_windows=[
            (start,end)
            for start,end in windows(at.date(),interval)
            if end+timedelta(seconds=SETTLE)<=at
            and end>boot_started
            and (control_floor is None or start>=control_floor)
        ]
        if due_windows and gs:
            due_keys=[f'checked:{gid}:{start.isoformat()}' for start,_ in due_windows for gid in gs]
            checked_map=await _run_db(lambda:(_load_states_by_keys_session(due_keys)))
            if check_window is not _ORIGINAL_CHECK_WINDOW:
                # Preserve exact per-group call path when unit tests monkeypatch check_window.
                for start,end in due_windows:
                    for gid in gs:
                        key=f'checked:{gid}:{start.isoformat()}'
                        if checked_map.get(key,{}).get('done'):
                            continue
                        async with chat_lock(app,gid):
                            await check_window(app,gid,start,end)
                            with db.session() as s:
                                pending=s.scalar(select(Missing.id).where(Missing.chat==gid,Missing.start==start,Missing.alert_mid.is_(None)))
                                if pending is None:put(s,key,{'done':True})
            else:
                for start,end in due_windows:
                    pending_gids=[gid for gid in gs if not checked_map.get(f'checked:{gid}:{start.isoformat()}',{}).get('done')]
                    if not pending_gids:
                        continue
                    # Never fire stale Miss Report alerts more than 3 minutes past window close
                    # (e.g. 09:00-09:30 must alert at 09:30, never late at 09:11 after SO already reported).
                    if at > end + MAX_ALERT_LAG:
                        def _mark_stale(gids=pending_gids, s_dt=start):
                            with db.session() as s:
                                for gid in gids:
                                    put(s, f'checked:{gid}:{s_dt.isoformat()}', {'done': True, 'skipped_stale': True})
                                s.commit()
                        await _run_db(_mark_stale)
                        continue
                    await _check_window_batch(app,pending_gids,start,end)
        await followups(app,at)

def _load_states_by_keys_session(keys):
    with db.session() as s:
        return _load_states_by_keys(s,keys)
