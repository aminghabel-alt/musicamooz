/* Compatibility adapter: same collection/doc interface, no UI/CSS changes.
   Polling every 10 seconds; deliberately no local fallback on connection failure. */
window.__musicSupabaseReady = (async () => {
 const cfg = window.MUSICAMOOZ_CONFIG;
 if (!cfg || cfg.url.includes('YOUR_') || cfg.publishableKey.includes('YOUR_')) throw Error('Supabase configuration missing');
 const client = window.supabase.createClient(cfg.url, cfg.publishableKey);
 const {data: {session}, error} = await client.auth.getSession();
 if (error) throw error;
 if (!session) { location.replace(new URL('login.html', location.href)); throw Error('Sign in required'); }
 const member = await client.from('music_members').select('display_name').eq('user_id', session.user.id).single();
 if (member.error || !member.data) throw Error('Account is not an approved editor');
 client.auth.onAuthStateChange(event => { if (event === 'SIGNED_OUT') location.replace(new URL('login.html', location.href)); });
 const listeners = new Set();
 const reviewUI=installSuggestionReview(client,session.user.id,member.data.display_name,listeners);
 const validId = id => /^[A-Za-z0-9_.~:@+-]{1,200}$/.test(id);
 function route(path) {
  const p = path.split('/');
  if (p.length === 1 && ['students','placements','suggestions'].includes(p[0])) return {table:p[0]};
  if (p.length === 3 && p[0] === 'students' && validId(p[1]) && ['lessons','exams'].includes(p[2])) return {table:p[2], student:p[1]};
  throw Error('Unsupported collection');
 }
 function collection(path, sort = null, cap = Infinity) {
  const r = route(path);
  async function get() {
   // Explicit pagination avoids Supabase's default response row cap.
   let rows = [];
   for (let offset = 0;; offset += 500) {
    let q = client.from(r.table).select('id,data').order('id').range(offset, offset + 499);
    if (r.student) q = q.eq('student_id', r.student);
    const {data, error} = await q; if (error) throw error;
    rows.push(...data); if (data.length < 500) break;
   }
   if (sort) rows.sort((a,b) => { const x=a.data[sort[0]], y=b.data[sort[0]]; return (x<y?-1:x>y?1:0)*(sort[1]==='desc'?-1:1); });
   return {docs:rows.slice(0,cap).map(row=>({id:row.id,data:()=>structuredClone(row.data)}))};
  }
  return {
   doc(id = crypto.randomUUID()) {
    if (!validId(id)) throw Error('Invalid id');
    return {id, collection:n=>collection(path+'/'+id+'/'+n),
     async set(data) {
      const row = {id, data}; if (r.student) row.student_id=r.student;
      const result=await client.from(r.table).upsert(row,{onConflict:r.student?'student_id,id':'id'}).select('id');
      if(result.error) throw result.error;
      if(result.data.length!==1) throw Error('Write denied');
      listeners.forEach(fn=>fn());
     },
     async delete() {
      let q=client.from(r.table).delete().eq('id',id); if(r.student) q=q.eq('student_id',r.student);
      const result=await q.select('id'); if(result.error) throw result.error;
      if(result.data.length!==1) throw Error('Delete denied or record missing');
      listeners.forEach(fn=>fn());
     }
    };
   },
   orderBy:(field,direction='asc')=>collection(path,[field,direction],cap),
   limit:n=>collection(path,sort,n), get,
   onSnapshot(callback,onError=console.error) {
    let active=true, running=false, again=false, previous='';
    async function refresh() {
     if (!active) return;
     if (running) {again=true;return;} running=true;
     try { const snap=await get(); const signature=JSON.stringify(snap.docs.map(d=>[d.id,d.data()]));
      if(active && signature!==previous){previous=signature;if(r.table==='suggestions')reviewUI.setRows(snap.docs);callback(snap);}
     } catch(error) {if(active) onError(error);} finally {running=false;if(again){again=false;refresh();}}
    }
    listeners.add(refresh); const timer=setInterval(refresh,10000); refresh();
    return ()=>{active=false;clearInterval(timer);listeners.delete(refresh);};
   }
  };
 }
 window.musicamoozSignOut = async () => {
  // Clear private draft on this device; old backups remain under user control.
  localStorage.removeItem('placement-draft');
  const {error}=await client.auth.signOut();if(error) throw error;
 };
 return {collection};
})();
// connect() awaits this promise later in the original page.
window.__musicSupabaseReady.catch(console.error);


/* Review extension: existing suggestions.data stays compatible with old backups.
   Legacy reply is preserved. New replies are append-only in reviewHistory.
   Existing approved-member RLS remains authoritative. */
function installSuggestionReview(client,userId,displayName,listeners) {
 const rows=new Map();
 let scheduled=false;
 const author=String(displayName||'عضو دفتر');
 const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;};
 const statuses={new:'تازه',review:'در حال بررسی',done:'انجام شد',wont:'انجام نمی‌شود'};
 const decisions={approved:'تأیید استاد',changes:'درخواست اصلاح',comment:'نظر استاد'};
 function schedule(){if(scheduled)return;scheduled=true;queueMicrotask(()=>{scheduled=false;decorate();});}
 function setRows(docs){rows.clear();for(const d of docs)rows.set(String(d.id),d.data());schedule();}
 function history(row){return Array.isArray(row.reviewHistory)?row.reviewHistory.filter(x=>x&&typeof x==='object'):[];}
 function currentDecision(row){
  const h=history(row);
  for(let i=h.length-1;i>=0;i--){
   if(h[i].kind==='solution')return '';
   if(h[i].kind==='review'&&['approved','changes'].includes(h[i].decision))return h[i].decision;
  }return '';
 }
 function updateHistory(card,row){
  const box=card.querySelector('.mr-history');if(!box)return;
  const h=history(row),signature=JSON.stringify([h,row.reply,row.status]);
  if(box.dataset.signature===signature)return;box.dataset.signature=signature;box.replaceChildren();
  const legacy=card.querySelector('.sug-r b');
  if(legacy)legacy.textContent='راهکار پیشنهادی قبلی'+(row.replyBy?' · '+row.replyBy:'')+':';
  for(const entry of h){
   const item=el('div','mr-entry');
   const title=entry.kind==='solution'?'راهکار مدیریت':(decisions[entry.decision]||'نظر استاد');
   item.append(el('strong','',title));
   const date=Number(entry.createdAt);let meta=String(entry.author||'عضو دفتر');
   if(Number.isFinite(date)&&date>0)try{meta+=' · '+new Intl.DateTimeFormat('fa-IR',{dateStyle:'medium',timeStyle:'short'}).format(new Date(date));}catch(_){}
   item.append(el('small','mr-meta',meta));
   if(entry.text)item.append(el('p','mr-text',String(entry.text)));
   box.append(item);
  }
  const decision=currentDecision(row);
  if(decision==='approved')box.append(el('div','mr-state mr-approved','تأیید استاد ثبت شده؛ در انتظار اجرای نهایی'));
  if(decision==='changes')box.append(el('div','mr-state mr-changes','درخواست اصلاح ثبت شده'));
  const st=card.querySelector('.mr-status');
  if(st&&document.activeElement!==st)st.value=statuses[row.status]?row.status:'new';
 }
 async function write(id,kind,text,decision,status){
  const {data:record,error}=await client.from('suggestions').select('id,data').eq('id',id).single();
  if(error||!record)throw Error('خواندن پیشنهاد انجام نشد.');
  const before=record.data, next={...before,updatedAt:Math.max(Date.now(),Number(before.updatedAt||0)+1)};
  if(kind==='status'){if(!statuses[status])throw Error('وضعیت نامعتبر است.');next.status=status;}
  else{
   const hasSolution=Boolean(String(before.reply||'').trim())||history(before).some(x=>x.kind==='solution');
   if(kind==='review'&&!hasSolution)throw Error('ابتدا راهکار مدیریت ثبت شود.');
   const entry={kind,text,author,userId,createdAt:Date.now()};
   if(kind==='review')entry.decision=decision;
   next.reviewHistory=[...history(before),entry];
   next.status='review';
  }
  // Optimistic concurrency guard: never overwrite a response saved by another member.
  let q=client.from('suggestions').update({data:next}).eq('id',id);
  if(before.updatedAt==null)q=q.is('data->>updatedAt',null);
  else q=q.eq('data->>updatedAt',String(before.updatedAt));
  const result=await q.select('id');
  if(result.error)throw Error('ذخیره انجام نشد. مجوز و اتصال را بررسی کن.');
  if(result.data.length!==1)throw Error('پیشنهاد هم‌زمان تغییر کرده یا مجوز ذخیره وجود ندارد. دوباره تلاش کن.');
  rows.set(id,next);schedule();listeners.forEach(fn=>fn());
 }
 function field(labelText,control){const label=el('label','mr-field');label.append(el('span','',labelText),control);return label;}
 function select(options){const node=el('select','');for(const [v,t] of Object.entries(options)){const o=el('option','',t);o.value=v;node.append(o);}return node;}
 function addControls(card,row){
  const id=String(card.dataset.id),details=card.querySelector('.sug-e');if(!details)return;
  card.dataset.mrEnhanced='1';
  const legacyFields=details.querySelector('.sug-ef'),legacyActions=details.querySelector('.actions');
  if(legacyFields)legacyFields.hidden=true;
  if(legacyActions){legacyActions.hidden=true;/* no accidental edit of the old single response */}
  const summary=details.querySelector('summary');if(summary)summary.textContent='راهکار مدیریت، نظر استاد و وضعیت';
  const hist=el('div','mr-history');card.insertBefore(hist,details);
  const panel=el('div','mr-controls');
  const message=el('p','mr-message');message.setAttribute('role','status');
  const sol=el('textarea','');sol.rows=3;sol.placeholder='راهکار پیشنهادی برای بررسی استاد';
  const review=el('textarea','');review.rows=3;review.placeholder='نظر، دلیل تأیید یا اصلاح پیشنهادی';
  const decision=select({comment:'ثبت نظر',approved:'تأیید راهکار',changes:'درخواست اصلاح'});
  const sb=el('button','btn','ثبت راهکار');sb.type='button';
  const rb=el('button','btn primary','ثبت نظر استاد');rb.type='button';
  const st=select(statuses);st.className='mr-status';st.value=statuses[row.status]?row.status:'new';
  const tb=el('button','btn quiet','ذخیره وضعیت');tb.type='button';
  const existingDelete=legacyActions&&legacyActions.querySelector('[data-act="sug-del"]');
  function bind(button,kind,getText,getDecision,getStatus,clear){
   button.addEventListener('click',async()=>{
    const text=getText(),d=getDecision(),status=getStatus();
    if(kind==='solution'&&!text){message.textContent='راهکار را وارد کن.';return;}
    if(kind==='review'&&d!=='approved'&&!text){message.textContent='نظر یا اصلاح پیشنهادی را بنویس.';return;}
    button.disabled=true;message.textContent='در حال ذخیره…';
    try{await write(id,kind,text,d,status);clear();message.textContent='ذخیره شد.';}
    catch(e){message.textContent=e.message||'ذخیره انجام نشد.';}
    finally{button.disabled=false;}
   });
  }
  bind(sb,'solution',()=>sol.value.trim(),()=>'',()=>'',()=>{sol.value='';});
  bind(rb,'review',()=>review.value.trim(),()=>decision.value,()=>'',()=>{review.value='';decision.value='comment';});
  bind(tb,'status',()=>'',()=>'',()=>st.value,()=>{});
  const p1=el('section','mr-section');p1.append(el('h4','','راهکار مدیریت'),field('متن راهکار',sol),sb);
  const p2=el('section','mr-section');p2.append(el('h4','','نظر استاد'),field('نتیجه بررسی',decision),field('توضیح (برای تأیید اختیاری)',review),rb);
  const p3=el('section','mr-section mr-statusline');p3.append(field('وضعیت اجرا',st),tb);if(existingDelete){const delRow=el('div','actions');delRow.append(existingDelete);p3.append(delRow);}
  panel.append(p1,p2,p3,message);details.append(panel);
  // Preserve the drafts until the card is replaced; regular polling won't replace a focused form.
  updateHistory(card,row);
 }
 function decorate(){
  const cards=document.querySelectorAll('#sug-listbox .sug[data-id]');
  for(const card of cards){const row=rows.get(String(card.dataset.id));if(!row)continue;if(!card.dataset.mrEnhanced)addControls(card,row);else updateHistory(card,row);}
 }
 function start(){
  const style=el('style');style.textContent='.mr-history:empty{display:none}.mr-entry{margin:8px 0;padding:10px 12px;border:1px solid var(--line,#ddd);border-radius:8px;background:var(--surface,#fff)}.mr-meta{display:block;color:var(--muted,#666);font-size:12px}.mr-text{white-space:pre-wrap;margin:5px 0 0}.mr-state{margin:8px 0;font-weight:600}.mr-approved{color:var(--ok,#287052)}.mr-changes{color:var(--warn,#865900)}.mr-controls{display:grid;gap:12px;margin:10px 0}.mr-section{display:grid;gap:7px;border-top:1px solid var(--line,#ddd);padding-top:10px}.mr-section h4{margin:0}.mr-field{display:grid;gap:3px}.mr-field span{font-size:13px;color:var(--muted,#666)}.mr-field textarea,.mr-field select{font:inherit;width:100%;padding:7px;border:1px solid var(--line,#ddd);border-radius:6px;background:var(--surface,#fff);color:var(--ink,#222)}.mr-section button{justify-self:start}.mr-statusline{grid-template-columns:1fr auto;align-items:end}.mr-message{margin:0;font-size:13px}.sug-e .sug-ef[hidden],.sug-e .actions[hidden]{display:none!important}.sug-r{white-space:pre-wrap}';
  document.head.append(style);
  new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});schedule();
 }
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
 return {setRows};
}
