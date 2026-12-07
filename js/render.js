// render.js — the core render orchestrator plus the cross-cutting row
// mutators (uf/setStatus/toggleField/...) and the detail-panel controller.
// Kept together because they share render() and the `ui` view state.

// DESIGNER_LIST / ANIMATOR_LIST / VO_LIST moved out with the subtask cells
// they fed — they now live in data/subtask-columns.js.
import { STATUS_LABELS, PHASE_LABELS, STATUS_CYCLE, CU_STATUSES, ALL_TAGS, AM_LIST, PRODUCT_TYPE_LIST, PRODUCT_STYLE_MAP, PRODUCT_TIER_MAP, CLOSEOUT_ITEMS } from './data/constants.js';
import { esc, fmtDate, daysLeft, fmtNextActivity, tagColor, tagTextColor, tagBorderColor, tagChip, statusBadge, phasePill, tagsHtml, df, fmtRelTime, fmtAbsTime, isProjectRow, gmailThreadUrl, fmtAmount } from './utils.js';
import { SUBTASK_COLUMNS, SUBTASK_COLS } from './data/subtask-columns.js';
import { db, save } from './store.js';
import { ui } from './state.js';
import { A, register } from './bus.js';

// Timestamp for the Inbox panel's Latest column. Not fmtRelTime(): that one
// is tuned for the activity log, where "3h ago" is the useful framing and
// anything past 30 days collapses to a bare "Jul 20" with no time at all.
// Mail wants the opposite emphasis — which day, and when on that day — so
// this always renders both parts, with an explicit separator between them
// rather than the comma-run-together that toLocaleString produces.
// Same-year dates drop the year to keep the narrow column from wrapping.
function fmtEmailTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString('en-US',
    sameYear ? { month: 'short', day: 'numeric' }
             : { month: 'short', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${date}  ${time}`;
}

// Tracks the parent strip currently animating into a new status section, so
// render() can stamp the pre-offset `.fps-enter` class on it synchronously.
let _enteringId = null;

function getChildren(pid){ return db.rows.filter(r=>r.parentId===pid); }

// ── SIGNAL STRENGTH (staleness) ────────────────────────────────────────────
// Reception bars showing how recently this project was touched. Derived from
// real ISO timestamps: the newest entry in activityLog or comments.
// 4 bars = touched in the last 2 days … 0 bars = 30+ days (or never).
function lastTouched(row){
  const stamps = [];
  const log = row.activityLog || [];
  if (log[0] && log[0].at) stamps.push(new Date(log[0].at).getTime());
  const cs = row.comments || [];
  const lastC = cs[cs.length - 1];
  if (lastC && lastC.at) stamps.push(new Date(lastC.at).getTime());
  const valid = stamps.filter(t => !isNaN(t));
  return valid.length ? Math.max(...valid) : null;
}

function signalStrength(row){
  const t = lastTouched(row);
  if(!t) return { bars:0, days:null, label:'No signal — no recorded activity' };
  const days = Math.floor((Date.now() - t) / 86400000);
  let bars;
  if(days <= 2) bars = 4;
  else if(days <= 7) bars = 3;
  else if(days <= 14) bars = 2;
  else if(days <= 30) bars = 1;
  else bars = 0;
  const ago = days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`;
  return { bars, days, label:`Last activity ${ago}` };
}

function signalBarsHTML(row){
  const s = signalStrength(row);
  const bars = [1,2,3,4].map(i =>
    `<i class="sig-bar${i <= s.bars ? ' on' : ''}"></i>`
  ).join('');
  return `<span class="sig-strength sig-${s.bars}" title="${esc(s.label)}" aria-label="${esc(s.label)}">${bars}</span>`;
}

// ── PROJECT BRIEF ──────────────────────────────────────────────────────────
// The brief itself is authored in the detail panel (see openDetail). The strip
// carries only a readout: a page glyph sitting to the LEFT of the signal bars,
// which reveals the full text in a hover popover.
//
// Two states, following the same rule as the pencil next to it: an empty brief
// is hover-reveal only (nothing to read, so it shouldn't spend a glyph on every
// row), a filled one is always visible — it is a readout, like the bars.

function briefText(row){ return (row.brief||'').trim(); }

function briefIconHTML(row){
  const has = !!briefText(row);
  return `<span class="fps-brief-icon${has?' has-brief':''}" id="brf-${row.id}"
        role="button" tabindex="0"
        title="${has?'Project brief — click to edit':'No project brief — click to add one'}"
        aria-label="${has?'Project brief':'Add project brief'}"
        onmouseenter="A.openBriefPop('${row.id}')"
        onmouseleave="A.hideBriefPopSoon()"
        onfocus="A.openBriefPop('${row.id}')"
        onblur="A.hideBriefPopSoon()"
        onclick="event.stopPropagation();A.openBriefEditor('${row.id}')"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();A.openBriefEditor('${row.id}')}"
    ><svg viewBox="0 0 16 16" width="12" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 1.8h6L13 5v9.2H3.5z"/><path d="M9.5 1.8V5H13"/><path d="M5.6 8h5M5.6 10.4h5M5.6 5.6h2"/></svg></span>`;
}

// Repaints just the icon after an edit, rather than re-rendering the board —
// the detail panel is open over it and a full render() would rebuild the strip
// under the textarea the user is still typing in.
function refreshBriefIcon(id){
  const row=db.rows.find(r=>r.id===id); if(!row) return;
  const el=document.getElementById('brf-'+id);
  if(el) el.outerHTML=briefIconHTML(row);
}

function latestComment(row){ return row.comments&&row.comments.length ? row.comments[row.comments.length-1] : null; }

// Strip dates drop the year: "8/24", not "8/24/26". The strip is a working
// surface for the current cycle, and the year was the least-read glyph on it.
// (fmtDate — with the year — is still what the detail panel and modals use.)
function fmtStripDate(iso){
  if(!iso) return null;
  const [, m, d] = iso.split('-');
  return `${+m}/${+d}`;
}

// Days Left is DERIVED from Due Date, and it is the only live number and the
// only conditional colour on the strip. Two rules the design depends on:
//   · no due date renders NOTHING — not an em-dash, not a placeholder. Its
//     absence is what tells you to set the due date first, and giving it an
//     add-affordance would imply it is separately editable. It isn't.
//   · neutral above 14 days, amber at 14 or below, red at 7 or below/overdue.
function daysLeftHTML(row){
  if(!row.due) return '';
  const dl = daysLeft(row.due);
  const cls = dl <= 7 ? ' is-crit' : dl <= 14 ? ' is-warn' : '';
  // Overdue reads as a signed count ("-12 days"), not prose ("12 days over").
  // The minus sign carries it, the red carries it, and the phrase was costing
  // the slot ~30px of width for a case that is already unmissable.
  const unit = Math.abs(dl) === 1 ? 'day' : 'days';
  return `<span class="fps-days-val${cls}">${dl} ${unit}</span>`;
}

// One link cell, in either state. Filled, the label IS the link text — the
// truncated hostname it replaces ("crm.zoh…") was unreadable and unused, so
// this deletes a label and a useless value at once. Empty, the same label sits
// under a dotted underline and swaps to the input on click.
function stripLinkField(row, label, field, idPrefix){
  const val = row[field];
  const inpId = `${idPrefix}-inp-${row.id}`;
  const lnkId = `${idPrefix}-lnk-${row.id}`;
  const input = `<input class="fps-input" value="${esc(val||'')}" placeholder="URL"
      onblur="uf('${row.id}','${field}',this.value)" style="display:none" id="${inpId}">`;
  if(!val){
    return `<div class="fps-field-val">
      <span class="fps-empty" id="${lnkId}" role="button" tabindex="0"
            onclick="toggleLinkEdit('${inpId}','${lnkId}')"
            onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleLinkEdit('${inpId}','${lnkId}')}"
        >${label}</span>${input}</div>`;
  }
  const href = (val.startsWith('http') ? '' : 'https://') + esc(val);
  return `<div class="fps-field-val" style="gap:4px">
    <a href="${href}" target="_blank" rel="noopener" class="fps-link" title="${esc(val)}">${label}</a>
    ${input}
    <span class="fps-link-btn" role="button" tabindex="0" id="${lnkId}" title="Edit"
          onclick="toggleLinkEdit('${inpId}','${lnkId}')"
          onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleLinkEdit('${inpId}','${lnkId}')}"
      >✎</span></div>`;
}

function render(){
  // Every strip is about to be replaced, including the ones the comment and
  // brief popovers are anchored to — they would be left floating over a
  // rebuilt board.
  closeStripComment();
  closeBriefPop();
  const wrap=document.getElementById('list-wrap');
  wrap.innerHTML='';

  const STATUS_ORDER = { kickoff:0, production:1, limbo:2, done:3, closed:4 };
  const STATUS_SECTION_LABELS = { kickoff:'Kickoff', production:'In Production', limbo:'In Limbo', done:'Done', closed:'Closed' };
  // isProjectRow(), not a bare parentId===null: a task removed from a project
  // is parked with a null parentId too (see clickup.js), and testing parentId
  // alone would draw every parked task on the board as an empty project strip.
  const parents=db.rows.filter(isProjectRow).sort((a,b)=>{
    const sd=(STATUS_ORDER[a.status]??9)-(STATUS_ORDER[b.status]??9);
    if(sd!==0) return sd;
    if(!a.due && !b.due) return 0;
    if(!a.due) return 1;
    if(!b.due) return -1;
    return new Date(a.due)-new Date(b.due);
  });

  // ── EMAIL INDEX ────────────────────────────────────────────────────────────
  // db.gmailEmails indexed by label id, built ONCE per render and shared by
  // every project below.
  //
  // It used to be scanned per project instead — twice, in fact: once for the
  // Inbox tab's unread dot and once for the Inbox panel's own table, each a
  // full pass over every synced thread with a nested .some() over its labels.
  // That made the cost of a render projects × emails × labels, and
  // workspace.gmail_emails only ever grows (api/sync-gmail-threads.js merges
  // new threads into it and never prunes), so every edit on the board got
  // slower as the mail archive got bigger — the freeze-on-every-click.
  //
  // One pass over the emails, then each project reads only its own labels'
  // buckets.
  const emailsByLabel = new Map();
  for (const e of (db.gmailEmails || [])) {
    for (const lid of (e.labelIds || [])) {
      let bucket = emailsByLabel.get(lid);
      if (!bucket) emailsByLabel.set(lid, bucket = []);
      bucket.push(e);
    }
  }
  // The threads carrying any of `ids`, each thread once. A thread labelled for
  // two of a project's labels appears in both buckets, and counting it twice
  // would have overstated the unread dot — hence the identity Set rather than a
  // plain concat. Safe to compare by identity: every bucket holds the same
  // objects from db.gmailEmails, not copies.
  const emailsForLabels = ids => {
    if (!ids || !ids.length) return [];
    if (ids.length === 1) return emailsByLabel.get(ids[0]) || [];
    const seen = new Set();
    const out = [];
    for (const lid of ids) {
      for (const e of (emailsByLabel.get(lid) || [])) {
        if (seen.has(e)) continue;
        seen.add(e);
        out.push(e);
      }
    }
    return out;
  };

  // Group parents by status, only showing groups that have visible cards
  const groups = {};
  STATUS_CYCLE.forEach(s=>{ groups[s]=[]; });

  parents.forEach(parent=>{
    const children=getChildren(parent.id);
    if(ui.currentFilter!=='all'){
      const selfOk=A.matchesFilter(parent);
      const childOk=children.some(c=>A.matchesFilter(c));
      if(!selfOk&&!childOk) return;
    }
    groups[parent.status].push(parent);
  });

  STATUS_CYCLE.forEach(status=>{
    const groupParents=groups[status];
    if(!groupParents||!groupParents.length) return;

    // Section header
    const header=document.createElement('div');
    header.className='status-section-header';
    header.style.cursor='pointer';
    const sectionCollapsed=ui.sectionState[status]||false;
    header.innerHTML=`
      <span class="status-section-caret" style="font-size:10px;color:var(--text3);transition:transform .15s;display:inline-block;transform:${sectionCollapsed?'rotate(-90deg)':'rotate(0deg)'}"">▼</span>
      <span class="status-section-label ssl-${status}">${STATUS_SECTION_LABELS[status]}</span>
      <span class="status-section-count">${groupParents.length}</span>
      <div class="status-section-line sll-${status}"></div>`;
    header.onclick=()=>toggleSection(status);
    wrap.appendChild(header);

    if(sectionCollapsed) return;

    groupParents.forEach(parent=>{
      const children=getChildren(parent.id);

    const block=document.createElement('div');
    block.className='fps-block'+(_enteringId===parent.id?' fps-enter':'');
    block.id='block-'+parent.id;

    // ── FLIGHT PROGRESS STRIP ────────────────────────────────────────────
    const lastComment=latestComment(parent);
    const hasKids=children.length>0;

    const strip=document.createElement('div');
    strip.className='fps'+(parent.io?'':' io-unchecked');
    strip.id='fps-'+parent.id;

    strip.innerHTML=`
      <div class="fps-tab fps-tab-${parent.status}${parent.io?' io-checked':''}" onclick="toggleField('${parent.id}','io')" title="Toggle I/O" role="button" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleField('${parent.id}','io')}"></div>
      <div class="fps-body">
        <div class="fps-top">
          <span class="fps-name-wrap">
            <span class="fps-name" onclick="openDetail('${parent.id}')">${esc(parent.name)}</span>
            <button class="fps-edit-icon" title="Edit project" aria-label="Edit project" onclick="event.stopPropagation();A.openParentModal('${parent.id}')">
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2L6 12l-2.6.6.6-2.6 7.5-7.5z"/><path d="M10.5 3.5l2 2"/></svg>
            </button>
            ${briefIconHTML(parent)}
            ${signalBarsHTML(parent)}
          </span>
          ${A.gmailLabelTags(parent)}
          <div class="fps-status-wrap" style="position:relative;flex-shrink:0">
            <select class="fps-status fps-status-${parent.status}" onchange="setStatus('${parent.id}',this.value)" style="cursor:pointer;padding-right:4px">
              ${STATUS_CYCLE.map(s=>`<option value="${s}"${parent.status===s?' selected':''}>${STATUS_LABELS[s]}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="fps-fields">
          <!-- Collapses whichever panel is open; opens Subtasks when none is
               (see toggleStripPanel). Rotated open while ANY panel is showing,
               not just Subtasks — it is the strip's expand/collapse state the
               chevron reports, which is also what the click acts on.
               Sits above the table it opens, at the head of the tags line. -->
          <button class="fps-caret${panelOpen(parent)?' open':''}"
                  title="${panelOpen(parent)?'Hide panel':'Show subtasks'}"
                  aria-label="${panelOpen(parent)?'Hide panel':'Show subtasks'}"
                  aria-expanded="${panelOpen(parent)}"
                  onclick="event.stopPropagation();A.toggleStripPanel('${parent.id}')">
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>
          </button>
          <div class="fps-field" style="width:144px;flex-shrink:0">
            <div class="fps-tags">${(parent.tags||[]).length
              ? (parent.tags||[]).map(tagChip).join('')
              : `<span class="fps-tag-empty" role="button" tabindex="0" onclick="openDetail('${parent.id}')">Tag</span>`}</div>
          </div>
          <div class="fps-field" style="width:440px;flex-shrink:1;min-width:140px">
            <div class="fps-comment-preview" id="fcp-${parent.id}" role="button" tabindex="0"
                 title="${stripCommentTitle(parent)}"
                 onclick="A.openStripComment('${parent.id}')"
                 onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();A.openStripComment('${parent.id}')}"
              >${stripCommentPreviewHTML(parent)}</div>
          </div>
          <div class="fps-field" style="width:118px;flex-shrink:0;position:relative">
            ${(()=>{
              const label=fmtNextActivity(parent.nextActivity);
              const pastClass=label&&(label.startsWith('Last')||label==='Yesterday'||label.endsWith('ago'))?'past':label==='Today'?'today':label&&(label==='Tomorrow'||label.startsWith('Next'))?'soon':'';
              const click=`A.openDatePicker('${parent.id}','nextActivity','na-lbl-${parent.id}')`;
              // The prefix stays OUTSIDE the click target so the slot cannot
              // change width while the picker is open.
              return (label
                ? `<span class="fps-pre">→</span><span class="fps-next-label ${pastClass}" id="na-lbl-${parent.id}" onclick="${click}" title="Click to set date" style="cursor:pointer">${label}</span>`
                : `<span class="fps-next-label fps-empty" id="na-lbl-${parent.id}" onclick="${click}" title="Click to set date">Next</span>`)
                + `<input type="date" id="na-${parent.id}" value="${parent.nextActivity||''}" onchange="uf('${parent.id}','nextActivity',this.value)" style="position:absolute;opacity:0;width:0;height:0;top:0;left:0">`;
            })()}
          </div>
          <div class="fps-field" style="width:88px;flex-shrink:0">${daysLeftHTML(parent)}</div>
          <div class="fps-field" style="width:96px;position:relative">
            ${parent.due ? `<span class="fps-pre">Due</span>` : ''}
            <span class="fps-next-label${parent.due?(daysLeft(parent.due)<0?' past':''):' fps-empty'}" id="due-lbl-${parent.id}" onclick="A.openDatePicker('${parent.id}','due','due-lbl-${parent.id}')" style="cursor:pointer">${fmtStripDate(parent.due)||'Due'}</span>
            <input type="date" id="due-inp-${parent.id}" value="${parent.due||''}" onchange="uf('${parent.id}','due',this.value)" style="position:absolute;opacity:0;width:0;height:0;top:0;left:0">
          </div>
          <div class="fps-field" style="width:90px;position:relative">
            ${parent.oeStart ? `<span class="fps-pre">OE</span>` : ''}
            <span class="fps-next-label${parent.oeStart?'':' fps-empty'}" id="oe-lbl-${parent.id}" onclick="A.openDatePicker('${parent.id}','oeStart','oe-lbl-${parent.id}')" style="cursor:pointer">${fmtStripDate(parent.oeStart)||'OE'}</span>
            <input type="date" id="oe-inp-${parent.id}" value="${parent.oeStart||''}" onchange="uf('${parent.id}','oeStart',this.value)" style="position:absolute;opacity:0;width:0;height:0;top:0;left:0">
          </div>
          <!-- Width comes from --am-name-chars in main.css, not from the longest
               name in AM_LIST: one long name shouldn't cost every strip the width. -->
          <div class="fps-field fps-field-am">
            <select class="fps-select${parent.am?'':' is-empty'}" title="${esc(parent.am||'')}"
                    onchange="this.classList.toggle('is-empty',!this.value);uf('${parent.id}','am',this.value)">
              <option value="">AM</option>
              ${AM_LIST.map(a=>`<option value="${a}"${parent.am===a?' selected':''}>${a}</option>`).join('')}
            </select>
          </div>
          <div class="fps-field" style="width:74px;flex-shrink:0">
            ${stripLinkField(parent,'Zoho','zohoLink','zh')}
          </div>
          <div class="fps-field" style="width:96px;flex-shrink:0">
            ${stripLinkField(parent,'Estimate','estimateLink','est')}
          </div>
          <div class="fps-field" style="width:94px;flex-shrink:0">
            ${stripLinkField(parent,'Dropbox','dropboxLink','db')}
          </div>
          <div class="fps-field" style="width:48px">
            <span class="fps-brand${parent.branding?' on':''}" role="checkbox"
                  aria-checked="${!!parent.branding}" tabindex="0"
                  aria-label="Branding received" title="Client branding received"
                  onclick="toggleField('${parent.id}','branding')"
                  onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleField('${parent.id}','branding')}"
              >B</span>
          </div>
        </div>
      </div>`;
    block.appendChild(strip);

    // ── TOOL GRID ─────────────────────────────────────────────────────────
    const gridWrap = document.createElement('div');
    gridWrap.className = 'tool-grid-wrap';
    const _ap = parent.activePanel||'none';
    const _assignedIds = (parent.gmailLabels||[]);
    // From the per-render email index above, not a fresh scan of every thread.
    const _projectEmails = emailsForLabels(_assignedIds);
    const _unread = _projectEmails.filter(e=>(e.labelIds||[]).includes('UNREAD')).length;
    // Same treatment as the Inbox dot, but two states — most incomplete first,
    // since only one dot fits. Red: a row (auto-filed from a 💰 email, or added
    // by hand) with no vendor typed in yet, i.e. data entry not finished. Gold:
    // every row is filled in, but one is still sitting at "Received" — entered,
    // not yet worked through the rest of the invoice statuses.
    const _invoices = parent.invoices||[];
    const _invDot = _invoices.some(inv=>!inv.vendor) ? 'alert'
                  : _invoices.some(inv=>inv.vendor && inv.status==='received') ? 'warn'
                  : '';
    // Links badge — red when any item is already done or distributed and still
    // missing a link that state makes required. Same push idiom as the Inbox
    // and Invoices dots: the grid tells you to look, the panel tells you why.
    const _linkDot = A.linksGapCount && A.linksGapCount(parent) ? 'alert' : '';
    const _tools = [
      {id:'subtasks', label:'Subtasks'},
      {id:'emails',   label:'Inbox', badge:_unread?'alert':''},
      {id:'timeline', label:'Timeline'},
      {id:'info',     label:'Info'},
      {id:'templates',label:'Templates'},
      {id:'links',    label:'Links', badge:_linkDot},
      {id:'invoices', label:'Invoices', badge:_invDot},
      {id:'distro',   label:'Distro'},
      {id:'closeout', label:'Closeout'},
    ];
    const _toolGrid = document.createElement('div');
    _toolGrid.className = 'tool-grid';
    _tools.forEach(t=>{
      const btn = document.createElement('div');
      btn.className = 'tg-btn'+(_ap===t.id?' active':'');
      btn.title = t.label;
      btn.onclick = (()=>{ const _id=parent.id,_t=t.id; return ()=>setPanel(_id,_t); })();
      // Dot is a sibling of the label, not inside it: the label clips with
      // overflow:hidden for its ellipsis, which shaved the dot's ring off.
      btn.innerHTML = '<span class="tg-btn-label">'+t.label+'</span>'+(t.badge?'<span class="tg-unread is-'+t.badge+'"></span>':'');
      _toolGrid.appendChild(btn);
    });
    gridWrap.appendChild(_toolGrid);
    strip.appendChild(gridWrap);

    // ── STRIP ACTIONS removed: +Subtask lives in the subtasks panel; Edit is now
    //    the pencil next to the title; project delete moved into the detail panel.

    // ── SUBTASK TABLE ─────────────────────────────────────────────────────
    const activePanel=parent.activePanel||'none';

    const subWrap=document.createElement('div');
    subWrap.className='subtask-wrap'+(activePanel!=='subtasks'?' hidden':'');
    subWrap.id='sub-'+parent.id;

    // ── BUILT ONLY WHEN OPEN ───────────────────────────────────────────────
    // This sheet, and the Inbox, Invoices and Closeout panels below it, used to
    // be built in full for EVERY project on EVERY render and then hidden with a
    // class — eleven panels' worth of DOM per project, of which at most one was
    // ever on screen. The newer panels (Info, Timeline, Distro, Templates,
    // Links) were already gated this way; these four were the originals and
    // predate the gate.
    //
    // It is not just markup. Hidden, each project still paid for its whole
    // subtask table (every column of every row), a full drag-and-drop wiring
    // pass, a timeline join that walks every dated plan task against every
    // deliverable, and an Inbox table row for every matching email thread —
    // all thrown away unseen. Since render() runs on every status toggle,
    // panel switch, tag change and strip edit (see uf()), that whole cost was
    // paid again on each one.
    //
    // Nothing outside render() reaches into these panels' interiors: the ids
    // on the tables and rows (tbody-*, tr-*) have no readers anywhere else,
    // and the handlers in panels/subtasks.js and panels/closeout.js walk up
    // from an element the user just clicked, which can only exist while the
    // panel is open. setPanel() ends in render(), so opening a panel builds it.
    const subOpen = activePanel==='subtasks';

    // Header and body are generated from ONE list of column keys (see
    // data/subtask-columns.js). They used to be two hardcoded sequences that
    // only agreed by position.
    const cols=SUBTASK_COLS.map(k=>SUBTASK_COLUMNS[k]).filter(Boolean);

    // Reordering is only offered on an unfiltered list. visibleChildren can be
    // a subset, and an index into a filtered view does not address the same
    // record in the full sibling array — dragging row 2 of 3 visible when 7
    // exist would move the wrong subtask. Rather than translate indices (and
    // leave the user dropping a row into a gap they can't see), the handles
    // are simply not rendered while a filter is active.
    const canReorder = ui.currentFilter==='all';

    // ctx is built ONCE PER SHEET, not once per row, and shared by every cell.
    // Cells receive it rather than importing from render.js, which would close
    // a module cycle (render.js imports the registry).
    // tl is the timeline join, also built once per sheet — buildStrips walks
    // every dated plan task against every deliverable, so doing it per row
    // would repeat that for each subtask. null when no plan has been pasted.
    if (subOpen) {
      const colCtx={ parent, canReorder, tl: A.tlPositionsFor(parent) };

      const table=document.createElement('table');
      table.className='sheet';
      table.innerHTML=`
        <thead><tr>
          ${cols.map(c=>`<th ${c.thAttr}>${c.label}</th>`).join('')}
        </tr></thead>
        <tbody id="tbody-${parent.id}"></tbody>`;
      subWrap.appendChild(table);
      const tbody=table.querySelector('tbody');
      const visibleChildren=ui.currentFilter==='all' ? children : children.filter(c=>A.matchesFilter(c));

      // indexOf() per row is a scan of the sibling array, so the drag indices
      // are taken from one pass over `children` instead — the same numbers,
      // without the quadratic lookup on a project with many items.
      const idxOf=new Map(children.map((c,i)=>[c,i]));

      visibleChildren.forEach(task=>{
        const tr=document.createElement('tr');
        tr.id='tr-'+task.id;
        if(canReorder) tr.dataset.idx=String(idxOf.get(task));
        tr.innerHTML=cols.map(c=>{
          const attr=typeof c.tdAttr==='function' ? c.tdAttr(task) : (c.tdAttr||'');
          return `<td ${attr}>${c.cell(task,colCtx)}</td>`;
        }).join('');
        tbody.appendChild(tr);
      });
      if(canReorder) A.attachSubtaskDnD(tbody, parent.id);
    }

    // Add-subtask control sits OUTSIDE .subtask-wrap, as a sibling after it —
    // not inside, and not as a final <tr>. Inside the wrap it inherits the
    // panel's white --panel background, its border, and its rounded bottom
    // corners, so it reads as a pale extra row still attached to the table.
    // Out here it sits directly on the page background, which lets the
    // table's bottom radius close off after the last real subtask and leaves
    // the button reading as an action below the card (the ClickUp pattern).
    const addWrap=document.createElement('div');
    addWrap.className='sub-add-wrap'+(activePanel!=='subtasks'?' hidden':'');
    addWrap.innerHTML=`
      <button class="add-task-btn" onclick="A.openSubtaskModal('${parent.id}')">
        <span style="font-size: 14px;line-height:1">+</span>&nbsp;Add subtask
      </button>`;

    block.appendChild(subWrap);
    block.appendChild(addWrap);

    // ── EMAIL PANEL ────────────────────────────────────────────────────────
    const emailWrap=document.createElement('div');
    emailWrap.className='email-wrap'+(activePanel!=='emails'?' hidden':'');
    emailWrap.id='email-'+parent.id;

    if (activePanel==='emails') {
    const assignedLabelIds=_assignedIds;
    // Already gathered for the unread dot above, from the per-render index.
    // Sorted on parsed timestamps rather than by constructing two Date objects
    // inside the comparator, which is a pair of allocations per comparison.
    const matchedEmails=_projectEmails
      .map(e=>[Date.parse(e.date)||0, e])
      .sort((a,b)=>b[0]-a[0])
      .map(p=>p[1]);

    // Label name lookup for the pills, built once for this project's table
    // instead of a .find() over every label definition per pill per row.
    const labelById=new Map((db.gmailLabelDefs||[]).map(l=>[l.id,l]));

    const emailTable=document.createElement('table');
    emailTable.className='email-sheet';
    emailTable.innerHTML=`
      <thead><tr>
        <th style="width:90px">Labels</th>
        <th style="width:200px">From</th>
        <th style="width:410px">Subject</th>
        <th style="width:100px">Latest</th>
        <th style="width:70px">Open</th>
      </tr></thead>
      <tbody id="emailbody-${parent.id}"></tbody>`;
    emailWrap.appendChild(emailTable);

    const emailTbody=emailTable.querySelector('tbody');

    if(!assignedLabelIds.length){
      const noLabelRow=document.createElement('tr');
      noLabelRow.innerHTML=`<td colspan="5" class="email-no-label">No Gmail labels assigned — use the sidebar to assign a label to this project.</td>`;
      emailTbody.appendChild(noLabelRow);
    } else if(!matchedEmails.length){
      const emptyRow=document.createElement('tr');
      emptyRow.innerHTML=`<td colspan="5" class="email-no-label">No emails found for assigned label(s).</td>`;
      emailTbody.appendChild(emptyRow);
    } else {
      matchedEmails.forEach(email=>{
        const isUnread=(email.labelIds||[]).includes('UNREAD');
        const unreadStyle=isUnread?'font-weight:700;color:var(--text)':'';
        const labelNames=(email.labelIds||[]).filter(lid=>lid!=='UNREAD'&&!(parent.gmailLabels||[]).includes(lid)).map(lid=>{
          const lbl=labelById.get(lid);
          if(!lbl) return '';
          const displayName = lbl.name.includes('/') ? lbl.name.split('/').pop() : lbl.name;
          return `<span class="email-label-pill" style="background:${lbl.bgColor||'#dcfce7'};color:${lbl.textColor||'#14532d'}">${esc(displayName)}</span>`;
        }).join('');
        const tr=document.createElement('tr');
        tr.innerHTML=`
          <td style="max-width:90px;${unreadStyle}">${labelNames||'<span class="dash">—</span>'}</td>
          <td style="max-width:200px;${unreadStyle}">${esc(email.from||'—')}</td>
          <td style="max-width:410px;${unreadStyle}">${esc(email.subject||'—')}</td>
          <td style="white-space:nowrap;${unreadStyle}" title="${esc(fmtAbsTime({at:email.date}))}">${esc(fmtEmailTime(email.date))}</td>
          <td style="text-align:center">
            ${email.threadId
              ? `<a class="email-link" href="${esc(gmailThreadUrl(email.threadId))}" target="_blank">
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3H3a1 1 0 00-1 1v9a1 1 0 001 1h9a1 1 0 001-1v-3M10 2h4m0 0v4m0-4L7 9"/></svg>
                  Open
                </a>`
              : '<span class="dash">—</span>'}
          </td>`;
        emailTbody.appendChild(tr);
      });
    }
    } // end if(activePanel==='emails')
    block.appendChild(emailWrap);

    // ── INVOICE TABLE ──────────────────────────────────────────────────────
    const invWrap=document.createElement('div');
    invWrap.className='inv-wrap'+(activePanel!=='invoices'?' hidden':'');
    invWrap.id='inv-'+parent.id;

    if (activePanel==='invoices') {

    const INV_TASK_LABELS={
      design:'Design', animation:'Animation', 'design-animation':'Design & Animation',
      voiceover:'Voiceover', captions:'Captions', translation:'Translation'
    };
    // Invoices saved before Tasks became a single dropdown carry a `tasks`
    // array from the old toggle buttons instead of `task`. Read through it until
    // the row is next edited (setInvoiceTask drops the array).
    const invTask=inv=>{
      if(inv.task!==undefined) return inv.task;
      const t=inv.tasks||[];
      if(t.includes('design')&&t.includes('animation')) return 'design-animation';
      return t[0]||'';
    };
    const INV_STATUSES=['received','documented','zohod','paid'];
    const INV_STATUS_LABELS={received:'Received',documented:'Documented',zohod:"Zoho'd",paid:'Paid'};

    const invTable=document.createElement('table');
    invTable.className='inv-sheet';
    invTable.innerHTML=`
      <thead><tr>
        <th style="width:22px"></th>
        <th style="width:200px">Mail</th>
        <th style="width:118px">Sent</th>
        <th style="width:160px">Vendor</th>
        <th style="width:120px">Invoice #</th>
        <th style="width:90px">Amount</th>
        <th style="width:160px">Tasks</th>
        <th style="width:120px">Status</th>
        <th style="width:34px"></th>
      </tr></thead>
      <tbody id="invbody-${parent.id}"></tbody>`;
    invWrap.appendChild(invTable);

    const invTbody=invTable.querySelector('tbody');
    const invoices=parent.invoices||[];

    // Thread lookup for the Mail column, built once for this table rather
    // than a .find() over every synced thread per invoice row.
    const emailByThread=new Map((db.gmailEmails||[]).map(e=>[e.threadId,e]));

    invoices.forEach((inv,idx)=>{
      const tr=document.createElement('tr');
      // Invoices are always shown in full — no filtering applies to this
      // table — so unlike subtasks the index is always the true one.
      tr.dataset.idx=String(idx);
      tr.innerHTML=`
        <td class="inv-handle-cell"><span class="drag-handle" title="Drag to reorder">⠿</span></td>
        <td style="max-width:200px">
          ${inv.threadId ? (()=>{
            // Live thread first (its sender tracks the newest message); the
            // snapshot taken when the row was filed covers a thread that has
            // since dropped out of the synced set.
            const m=emailByThread.get(inv.threadId)||{from:inv.mailFrom,subject:inv.mailSubject};
            const from=m.from||'';
            return `<a class="inv-mail-link" href="${esc(gmailThreadUrl(inv.threadId))}" target="_blank" title="${esc(m.subject||'Open in Gmail')}">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3H3a1 1 0 00-1 1v9a1 1 0 001 1h9a1 1 0 001-1v-3M10 2h4m0 0v4m0-4L7 9"/></svg>
                <span class="inv-mail-from">${esc(from||'Open in Gmail')}</span>
              </a>`;
          })() : '<span class="dash">—</span>'}
        </td>
        <td><input class="inv-input inv-date" type="date" value="${inv.sent||''}" onchange="A.updateInvoice('${parent.id}',${idx},'sent',this.value)"></td>
        <td><input class="inv-input" value="${esc(inv.vendor||'')}" placeholder="Vendor" onblur="A.updateInvoice('${parent.id}',${idx},'vendor',this.value)"></td>
        <td><input class="inv-input" value="${esc(inv.number||'')}" placeholder="INV-000" onblur="A.updateInvoice('${parent.id}',${idx},'number',this.value)"></td>
        <td><input class="inv-input" value="${esc(fmtAmount(inv.amount))}" placeholder="$0.00" onblur="A.updateInvoiceAmount('${parent.id}',${idx},this)" style="width:80px"></td>
        <td>
          <select class="inv-select" onchange="A.setInvoiceTask('${parent.id}',${idx},this.value)">
            <option value="">—</option>
            ${Object.entries(INV_TASK_LABELS).map(([k,l])=>`<option value="${k}"${invTask(inv)===k?' selected':''}>${l}</option>`).join('')}
          </select>
        </td>
        <td>
          <select class="inv-select" onchange="A.updateInvoice('${parent.id}',${idx},'status',this.value)">
            ${INV_STATUSES.map(s=>`<option value="${s}"${inv.status===s?' selected':''}>${INV_STATUS_LABELS[s]}</option>`).join('')}
          </select>
        </td>
        <td style="text-align:center">
          <button class="btn btn-ghost btn-sm" style="padding:1px 5px;font-size: 11px;color:var(--ink-3)" onclick="A.deleteInvoice('${parent.id}',${idx})">✕</button>
        </td>`;
      invTbody.appendChild(tr);
    });
    A.attachInvoiceDnD(invTbody, parent.id);

    } // end if(activePanel==='invoices')

    block.appendChild(invWrap);

    // Add-invoice control — same treatment as add-subtask above: a sibling
    // AFTER .inv-wrap rather than a final <tr>, so the table's bottom radius
    // closes after the last real invoice and the button sits on the page
    // background instead of inside the panel card.
    const addInvWrap=document.createElement('div');
    addInvWrap.className='inv-add-wrap'+(activePanel!=='invoices'?' hidden':'');
    addInvWrap.innerHTML=`
      <button class="add-inv-btn" onclick="A.addInvoice('${parent.id}')">
        <span style="font-size: 14px;line-height:1">+</span>&nbsp;Add invoice
      </button>`;
    block.appendChild(addInvWrap);

    // ── CLOSEOUT PANEL ─────────────────────────────────────────────────────
    {
      const coWrap=document.createElement('div');
      coWrap.className='closeout-wrap'+(activePanel!=='closeout'?' hidden':'');
      coWrap.id='co-'+parent.id;

      const closeout=parent.closeout||{};
      const total=CLOSEOUT_ITEMS.length;
      const completed=Object.values(closeout).filter(Boolean).length;
      const pct=Math.round(completed/total*100);

      if (activePanel==='closeout') coWrap.innerHTML=`
        <div class="closeout-progress">
          <div class="closeout-bar-wrap"><div class="closeout-bar" id="co-bar-${parent.id}" style="width:${pct}%"></div></div>
          <span class="closeout-count" id="co-count-${parent.id}">${completed} / ${total}</span>
        </div>
        <div class="closeout-grid">
          ${CLOSEOUT_ITEMS.map((item,i)=>{
            const done=!!closeout[i];
            return `<div class="closeout-item" onclick="A.toggleCloseoutItem('${parent.id}',${i})">
              <div class="closeout-check${done?' done':''}" id="co-check-${parent.id}-${i}"></div>
              <span class="closeout-label${done?' done':''}" id="co-label-${parent.id}-${i}">${esc(item)}</span>
            </div>`;
          }).join('')}
        </div>`;
      block.appendChild(coWrap);
    }

    // ── INFO PANEL ─────────────────────────────────────────────────────────
    // No longer a stub. Owns the full field record for both scopes — the
    // project (parent row) and each project item (subtask row). Body is built
    // by js/panels/info.js; this just mounts it.
    const infoWrap = document.createElement('div');
    infoWrap.className = 'info-wrap' + (activePanel !== 'info' ? ' hidden' : '');
    infoWrap.id = 'info-' + parent.id;
    // Only build the (large) form when the panel is actually open.
    if (activePanel === 'info') infoWrap.innerHTML = A.infoPanelHtml(parent);
    block.appendChild(infoWrap);

    // ── TIMELINE PANEL ─────────────────────────────────────────────────────
    // A receiver for the Timeline Tool's export, not a second Gantt engine.
    // Display only — it never writes dates back onto the rows.
    const tlWrap = document.createElement('div');
    tlWrap.className = 'timeline-wrap' + (activePanel !== 'timeline' ? ' hidden' : '');
    tlWrap.id = 'tl-' + parent.id;
    if (activePanel === 'timeline') tlWrap.innerHTML = A.timelinePanelHtml(parent);
    block.appendChild(tlWrap);

    // ── DISTRIBUTION PANEL ─────────────────────────────────────────────────
    // Assembles a client-ready distribution email from a template kit and emits
    // clean copy for Gmail. Copy path only — no auth yet.
    const distroWrap = document.createElement('div');
    distroWrap.className = 'distro-wrap' + (activePanel !== 'distro' ? ' hidden' : '');
    distroWrap.id = 'distro-' + parent.id;
    if (activePanel === 'distro') distroWrap.innerHTML = A.distroPanelHtml(parent);
    block.appendChild(distroWrap);

    // ── TEMPLATES PANEL ────────────────────────────────────────────────────
    // Generates pre-filled documents from the project record — an Email draft or
    // a Kickoff document. Body is built by js/panels/templates.js; this mounts it.
    const tplWrap = document.createElement('div');
    tplWrap.className = 'tpl-wrap' + (activePanel !== 'templates' ? ' hidden' : '');
    tplWrap.id = 'tpl-' + parent.id;
    if (activePanel === 'templates') tplWrap.innerHTML = A.templatesPanelHtml(parent);
    block.appendChild(tplWrap);

    // ── LINKS PANEL ────────────────────────────────────────────────────────
    // Every URL for the project and its items in one grid. Body is built by
    // js/panels/links.js; this mounts it.
    const linkWrap = document.createElement('div');
    linkWrap.className = 'links-wrap' + (activePanel !== 'links' ? ' hidden' : '');
    linkWrap.id = 'links-' + parent.id;
    if (activePanel === 'links') linkWrap.innerHTML = A.linksPanelHtml(parent);
    block.appendChild(linkWrap);

    wrap.appendChild(block);
    }); // end groupParents.forEach
  }); // end STATUS_CYCLE.forEach

  // Add new project button
  const addRow=document.createElement('div');
  addRow.className='add-strip-row';
  addRow.innerHTML=`<button class="add-strip-btn" onclick="A.openParentModal()"><span style="font-size: 17px;line-height:1">+</span> New Project</button>`;
  wrap.appendChild(addRow);
}

function toggleSection(status){
  ui.sectionState[status]=!ui.sectionState[status];
  render();
}

function toggleLinkEdit(inputId, btnId){
  const inp=document.getElementById(inputId);
  const btn=document.getElementById(btnId);
  if(!inp) return;
  const hidden=inp.style.display==='none';
  inp.style.display=hidden?'inline-block':'none';
  // The link fields are only ~60-100px wide, far too narrow to read a URL in.
  // While editing, pop the input into a wide floating overlay anchored to the
  // field (see .fps-link-editing in main.css).
  const slot = inp.closest('.fps-field-val');
  if(slot) slot.classList.toggle('fps-link-editing', hidden);
  // On a FILLED field the toggle is the ✎ glyph and flips to ✕. On an EMPTY one
  // the toggle is the placeholder itself ("Zoho"), so retexting it would eat the
  // label — hide it for the duration instead.
  if(btn){
    if(btn.classList.contains('fps-empty')) btn.style.visibility = hidden ? 'hidden' : '';
    else btn.textContent = hidden ? '✕' : '✎';
  }
  if(hidden){
    inp.focus(); inp.select();
    // Escape closes the editor without waiting for blur.
    inp.onkeydown = (e)=>{
      if(e.key==='Escape'||e.key==='Enter'){
        e.preventDefault(); inp.blur();
        // blur saves, and saving a link field usually re-renders — replacing
        // this input with a fresh, already-closed one under the same id. A
        // toggle by id would then find the fresh input and OPEN it, so the
        // editor popped back up after every Enter. Only close what's still here.
        if(inp.isConnected) toggleLinkEdit(inputId, btnId);
      }
    };
  }
}

function setPanel(id, panel){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  r.activePanel = r.activePanel===panel ? 'none' : panel;
  save(); render();
}

// Whether this strip has ANY panel showing. One place for the test because the
// caret below reads it three times (class, title, aria-expanded) and rows
// predating activePanel have no key at all.
function panelOpen(row){
  return !!row && (row.activePanel||'none')!=='none';
}

// The strip caret, under the project title. It is a COLLAPSE control first:
// whatever panel is showing — Closeout, Links, Invoices, any of them — the
// caret puts it away. Only when the strip is already shut does it open
// Subtasks, which is the one people want often enough to be worth a shortcut.
//
// It used to be setPanel(id,'subtasks') like the Subtasks button in the tool
// grid, which meant that with Closeout open the caret SWITCHED panels instead
// of closing anything — the strip stayed expanded and a panel nobody asked for
// appeared. Collapsing is what the chevron's shape promises.
//
// Deliberately not routed through setPanel(): its toggle is per-panel ("this
// one again? then none"), and the caret's question is the different one of
// "anything at all?".
function toggleStripPanel(id){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  r.activePanel = panelOpen(r) ? 'none' : 'subtasks';
  save(); render();
}

function toggleParent(id){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  r.collapsed=!r.collapsed;
  save(); render();
}

function setStatus(id, value){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  // ClickUp owns a linked item's status — see STATUS FROM CLICKUP in clickup.js.
  if(A.isCuLinked(r)) return;
  const oldStatus=r.status;
  if(oldStatus===value){ r.status=value; save(); render(); return; }
  A.logActivity(r,'status',oldStatus,value);

  // Only animate parent strips (children don't move between status sections).
  const block=document.getElementById('block-'+id);
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(!block || r.parentId!==null || prefersReduced){
    r.status=value; save(); render(); return;
  }

  // 1) Slide the current block out. When that finishes, rebuild + slide in.
  const onOut=()=>{
    // 2) Rebuild with the new block pre-offset off-screen (render stamps .fps-enter),
    //    so it never paints in its final position — this kills the flicker.
    _enteringId=id;
    r.status=value; save(); render();
    _enteringId=null;
    const newBlock=document.getElementById('block-'+id);
    if(!newBlock){ if(ui.detailId===id) openDetail(id); return; }
    // Stamp the strip's real height for slideInRight (see --fps-h in main.css).
    // scrollHeight, NOT offsetHeight: .fps-enter clamps the box to max-height:0
    // so the destination gap stays shut until the animation opens it, which
    // makes offsetHeight read 0 right here. scrollHeight reports the true
    // content height straight through that clamp.
    newBlock.style.setProperty('--fps-h', newBlock.scrollHeight+'px');
    // 3) On the next frame, swap the static offset for the slide-in animation.
    //    Guarded the same way as the out phase below, and for the same reason:
    //    rAF is suspended while a tab is backgrounded, and if it never fires the
    //    strip is left sitting at .fps-enter — which is now collapsed as well as
    //    transparent, so the row would look deleted rather than merely blank.
    //    Whichever of rAF or the fallback arrives first wins; startIn runs once.
    //    Adding the class late is still safe: a suspended CSS animation plays
    //    when the tab comes back, whereas .fps-enter would never resolve.
    let started=false;
    const startIn=()=>{
      if(started) return; started=true;
      clearTimeout(inTimer);
      newBlock.classList.remove('fps-enter');
      newBlock.classList.add('animating-in');
      // animationend bubbles — only react to the block's own animation, not a
      // lamp dot or progress fill finishing inside it.
      const onInEnd=(e)=>{
        if(e.target!==newBlock) return;
        newBlock.removeEventListener('animationend', onInEnd);
        newBlock.classList.remove('animating-in');
        // Measured for this one move only — a later panel toggle would make it
        // stale, so it doesn't outlive the animation that needed it.
        newBlock.style.removeProperty('--fps-h');
      };
      newBlock.addEventListener('animationend', onInEnd);
      if(ui.detailId===id) openDetail(id);
    };
    const inTimer=setTimeout(startIn, 200);
    requestAnimationFrame(()=>requestAnimationFrame(startIn));
  };

  // Run onOut exactly once, whichever comes first: the block's own animation
  // ending, or the fallback timer. Without the timer a backgrounded tab (which
  // suspends animations) would drop the status change entirely.
  let fired=false;
  const fire=()=>{ if(fired) return; fired=true; clearTimeout(timer); onOut(); };
  const onOutEnd=(e)=>{
    if(e.target!==block) return;   // ignore bubbled child animations
    block.removeEventListener('animationend', onOutEnd);
    fire();
  };
  const timer=setTimeout(fire, 600);
  // Stamp the strip's real height for slideOutRight (see --fps-h in main.css).
  // Measured here, before the class lands, so it reflects the strip as the user
  // currently sees it — open panel and all — rather than a fixed guess.
  block.style.setProperty('--fps-h', block.offsetHeight+'px');
  block.classList.add('animating-out');
  block.addEventListener('animationend', onOutEnd);
}

function cycleStatus(id){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  const next=STATUS_CYCLE[(STATUS_CYCLE.indexOf(r.status)+1)%STATUS_CYCLE.length];
  setStatus(id, next);
}

function toggleField(id,field){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  const old=r[field];
  r[field]=!r[field];
  A.logActivity(r,field,old,r[field]);
  save(); render();
}

function toggleBranding(id){ toggleField(id,'branding'); }

function toggleTag(id,tag){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  if(!r.tags) r.tags=[];
  const oldTags=[...r.tags];
  const idx=r.tags.indexOf(tag);
  if(idx>=0) r.tags.splice(idx,1); else r.tags.push(tag);
  A.logActivity(r,'tags',oldTags,[...r.tags]);
  save(); render();
  if(ui.detailId===id) openDetail(id);
}

function uf(id,field,value){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  if(field==='status' && A.isCuLinked(r)) return; // ClickUp owns it, as in setStatus()
  const old=r[field];
  r[field]=value;
  A.logActivity(r,field,old,value);
  save();
  // Same phase mirror as ufTask() — the detail panel edits the same field on
  // the same rows, so it has to push too or the two editors disagree about
  // what ClickUp shows. Gated: off during testing (see AUTO_PUSH_PHASE).
  if(field==='phase') A.pushPhaseOnEdit(r);
  // Only full re-render for fields that change visible strip elements.
  //
  // Every self-labelling field re-renders rather than being patched in place.
  // Each one now switches between two SHAPES, not just two texts — a filled
  // date is `<span class="fps-pre">Due</span> 8/24` while an empty one is a
  // single dotted `Due`, and a filled link is an <a> where an empty one is a
  // placeholder span. Hand-patching textContent cannot express that, and the
  // three partial-update paths that used to live here were what re-introduced
  // em-dashes and full-year dates after an edit.
  const isParent=isProjectRow(r);
  const needsRender=['status','activePanel','tags','io','branding'].includes(field)
    || (isParent && ['due','oeStart','nextActivity',
                     'zohoLink','estimateLink','dropboxLink'].includes(field));
  if(needsRender){ render(); return; }
  if(ui.detailId===id){
    document.getElementById('dp-meta').innerHTML=`${A.isItem(r)?A.itemStatusBadge(r):statusBadge(r.status)} ${phasePill(r.phase)} ${tagsHtml(r.tags)}`;
  }
}

function deleteRow(id){
  const r=db.rows.find(x=>x.id===id); if(!r)return;
  const kids=getChildren(id);
  if(!confirm(kids.length?'Delete this project and all its tasks?':'Delete this task?')) return;
  db.rows=db.rows.filter(x=>x.id!==id&&x.parentId!==id);
  if(ui.detailId===id) closeDetail();
  save(); render();
}

function openDetail(id){
  const row=db.rows.find(r=>r.id===id); if(!row)return;
  ui.detailId=id;
  const isParent=isProjectRow(row);
  document.getElementById('dp-title').textContent=row.name;
  document.getElementById('dp-meta').innerHTML=`${A.isItem(row)?A.itemStatusBadge(row):statusBadge(row.status)} ${phasePill(row.phase)} ${tagsHtml(row.tags)}`;

  const fields=isParent ? `
    ${df('Status',`<select class="fi" onchange="uf('${id}','status',this.value)">${STATUS_CYCLE.map(s=>`<option value="${s}"${row.status===s?' selected':''}>${STATUS_LABELS[s]}</option>`).join('')}</select>`)}
    ${df('I/O',`<input type="checkbox"${row.io?' checked':''} onchange="uf('${id}','io',this.checked)">`)}
    ${df('Tags',`<div style="display:flex;gap:4px;flex-wrap:wrap;">${ALL_TAGS.map(t=>{const a=(row.tags||[]).includes(t);return `<button data-tag="${esc(t)}" onclick="toggleTag('${id}',this.dataset.tag)" style="font-family:var(--font);font-size: 12px;font-weight:400;padding:3px 9px;border-radius:3px;border:1.5px solid ${a?tagBorderColor(t):'var(--line-2)'};cursor:pointer;color:${a?tagTextColor(t):'var(--ink-3)'};background:${a?tagColor(t):'var(--panel-2)'};transition:all .13s">${esc(t)}</button>`}).join('')}</div>`)}
    ${df('Due Date',`<input class="fi" type="date" value="${row.due||''}" onchange="uf('${id}','due',this.value)" style="width:160px">`)}
    ${df('OE Start',`<input class="fi" type="date" value="${row.oeStart||''}" onchange="uf('${id}','oeStart',this.value)" style="width:160px">`)}
    ${df('AM',`<select class="fi" onchange="uf('${id}','am',this.value)"><option value="">—</option>${AM_LIST.map(a=>`<option value="${a}"${row.am===a?' selected':''}>${a}</option>`).join('')}</select>`)}
    ${df('Zoho Link',`<input class="fi" value="${esc(row.zohoLink||'')}" onblur="uf('${id}','zohoLink',this.value)">`)}
    ${df('Estimate',`<input class="fi" value="${esc(row.estimateLink||'')}" onblur="uf('${id}','estimateLink',this.value)">`)}
    ${df('Dropbox',`<input class="fi" value="${esc(row.dropboxLink||'')}" onblur="uf('${id}','dropboxLink',this.value)">`)}
    ${df('Next Activity',`<input class="fi" type="date" value="${row.nextActivity||''}" onchange="uf('${id}','nextActivity',this.value)" style="width:160px">`)}
    ${df('Branding',`<input type="checkbox"${row.branding?' checked':''} onchange="uf('${id}','branding',this.checked)">`)}
  ` : `
    ${A.isCuLinked(row)
      ? df('Status',`<span class="fi-static">${esc(A.itemStatusLabel(row))}</span> <a href="${esc(A.cuTaskUrl(row))}" target="_blank" rel="noopener" class="fi-static-link">Change in ClickUp ↗</a>`)
      : df('Status',`<select class="fi" onchange="A.setItemStatus('${id}',this.value)">${CU_STATUSES.map(s=>`<option value="${esc(s.name)}"${A.itemStatusLabel(row)===s.name?' selected':''}>${esc(s.name)}</option>`).join('')}</select>`)}
    ${df('Phase',`<select class="fi" onchange="uf('${id}','phase',this.value)"><option value="">None</option>${Object.entries(PHASE_LABELS).map(([k,v])=>`<option value="${k}"${row.phase===k?' selected':''}>${v}</option>`).join('')}</select>`)}
    ${df('Tags',`<div style="display:flex;gap:4px;flex-wrap:wrap;">${ALL_TAGS.map(t=>{const a=(row.tags||[]).includes(t);return `<button data-tag="${esc(t)}" onclick="toggleTag('${id}',this.dataset.tag)" style="font-family:var(--font);font-size: 12px;font-weight:400;padding:3px 9px;border-radius:3px;border:1.5px solid ${a?tagBorderColor(t):'var(--line-2)'};cursor:pointer;color:${a?tagTextColor(t):'var(--ink-3)'};background:${a?tagColor(t):'var(--panel-2)'};transition:all .13s">${esc(t)}</button>`}).join('')}</div>`)}
    ${df('Due Date',`<input class="fi" type="date" value="${row.due||''}" onchange="uf('${id}','due',this.value)" style="width:160px">`)}
    ${df('AM',`<select class="fi" onchange="uf('${id}','am',this.value)"><option value="">—</option>${AM_LIST.map(a=>`<option value="${a}"${row.am===a?' selected':''}>${a}</option>`).join('')}</select>`)}
    ${df('New / Update',`<select class="fi" onchange="uf('${id}','newOrUpdate',this.value)"><option value="">—</option><option value="New"${row.newOrUpdate==='New'?' selected':''}>New</option><option value="Update"${row.newOrUpdate==='Update'?' selected':''}>Update</option></select>`)}
    ${df('Product Type','<select class="fi" onchange="'+(isParent?'uf(\''+id+'\',\'productType\',this.value)':'A.ufTaskAndRender(\''+id+'\',\'productType\',this.value)')+'"><option value="">—</option>'+PRODUCT_TYPE_LIST.map(t=>'<option value="'+t+'"'+(row.productType===t?' selected':'')+'>'+esc(t)+'</option>').join('')+'</select>')}
    ${df('Product Tier',(()=>{const tiers=PRODUCT_TIER_MAP[row.productType]||[];if(!tiers.length)return '<span style="font-size:12px;color:var(--text3)">Select a Product Type first</span>';return '<select class="fi" onchange="uf(\''+id+'\',\'productTier\',this.value)"><option value="">—</option>'+tiers.map(t=>'<option value="'+t+'"'+(row.productTier===t?' selected':'')+'>'+esc(t)+'</option>').join('')+'</select>';})())}
    ${df('Product Style',(()=>{const styles=PRODUCT_STYLE_MAP[row.productType]||[];if(!styles.length)return '<span style="font-size:12px;color:var(--text3)">N/A for this product type</span>';return '<select class="fi" onchange="uf(\''+id+'\',\'productStyle\',this.value)"><option value="">—</option>'+styles.map(s=>'<option value="'+s+'"'+(row.productStyle===s?' selected':'')+'>'+esc(s)+'</option>').join('')+'</select>';})())}
    ${df('Branding',`<input type="checkbox"${row.branding?' checked':''} onchange="uf('${id}','branding',this.checked)">`)}
    ${df('Zoho Link',`<input class="fi" value="${esc(row.zohoLink||'')}" onblur="uf('${id}','zohoLink',this.value)">`)}
    ${df('Dropbox',`<input class="fi" value="${esc(row.dropboxLink||'')}" onblur="uf('${id}','dropboxLink',this.value)">`)}
    ${df('Next Activity',`<input class="fi" type="date" value="${row.nextActivity||''}" onchange="uf('${id}','nextActivity',this.value)" style="width:160px">`)}
  `;

  document.getElementById('dp-body').innerHTML=`
    <div class="dp-section">
      <div class="dp-section-label">${isParent?'Project Fields':'Task Fields'}</div>
      ${fields}
    </div>
    ${isParent?`<div class="dp-section">
      <div class="dp-section-label">Project Brief</div>
      <textarea class="dp-brief" id="dp-brief-input"
        placeholder="Paste the generated project brief here…"
        oninput="A.saveBrief('${id}',this.value)"
        onchange="A.saveBrief('${id}',this.value)">${esc(row.brief||'')}</textarea>
      <div class="dp-brief-foot">
        <span class="dp-brief-hint">Autosaves as you type</span>
        <span class="dp-brief-status" id="dp-brief-status"></span>
      </div>
    </div>`:''}
    <div class="dp-section">
      <div class="dp-section-label">Comments</div>
      <div class="comments-list">${renderComments(row)}</div>
      <textarea class="comment-box" id="dp-comment-input" placeholder="Add a comment…"></textarea>
      <div style="margin-top:6px;display:flex;justify-content:flex-end">
        <button class="btn btn-primary btn-sm" onclick="postComment('${id}')">Post</button>
      </div>
    </div>
    ${isParent?`<div class="dp-section dp-danger-zone">
      <button class="btn btn-danger dp-delete-btn" onclick="deleteRow('${id}')">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px;vertical-align:-2px"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.6 9a1 1 0 001 1h4.8a1 1 0 001-1L12 4M6.5 7v4.5M9.5 7v4.5"/></svg>
        Delete Project
      </button>
    </div>`:''}
    ${!isParent&&row.clickupId&&row.parentId?`<div class="dp-section dp-danger-zone">
      <!-- Not in the danger colour, and not called Delete: this takes the task
           off the project and keeps every field in this panel. The board's ✕ on
           the same row does exactly this — repeated here because the panel is
           where someone is looking when they realise the item is filed wrong. -->
      <button class="btn btn-ghost dp-detach-btn" title="The task and its data are kept — assign it again from the ClickUp rail to restore it" onclick="A.detachCuRow('${id}')">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px;vertical-align:-2px"><path d="M6.5 9.5L9.5 6.5M7 3.5l1-1a2.8 2.8 0 014 4l-1 1M9 12.5l-1 1a2.8 2.8 0 01-4-4l1-1"/></svg>
        Remove from Project
      </button>
    </div>`:''}
    <div class="dp-section">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;border-bottom:1px solid var(--border);padding-bottom:5px">
        <span class="dp-section-label" style="margin-bottom:0;border-bottom:none;padding-bottom:0">Activity Log</span>
        <div style="display:flex;gap:6px">
          ${isParent?`<button class="btn btn-ghost btn-sm" style="font-size:11px" onclick="A.exportProjectActivity('${id}')">↓ Full Project CSV</button>`:''}
          <button class="btn btn-ghost btn-sm" style="font-size:11px" onclick="A.exportRowActivity('${id}')">↓ This ${isParent?'Project':'Task'} CSV</button>
        </div>
      </div>
      ${A.renderActivityLog(row)}
    </div>`;
  document.getElementById('detail-panel').classList.add('open');
}

function closeDetail(){ document.getElementById('detail-panel').classList.remove('open'); ui.detailId=null; }

function renderComments(row){
  if(!row.comments||!row.comments.length) return `<div class="no-comments">No comments yet.</div>`;
  return row.comments.map((c,i)=>`
    <div class="comment-card">
      <div class="comment-head">
        <span class="comment-author">${esc(c.author)}</span>
        <span class="comment-time" title="${esc(fmtAbsTime(c))}">${esc(fmtRelTime(c))}</span>
        <button class="btn btn-ghost btn-sm" style="padding:1px 5px;font-size: 11px;color:var(--ink-3);margin-left:auto" onclick="delComment('${row.id}',${i})">✕</button>
      </div>
      <div class="comment-text">${esc(c.text)}</div>
    </div>`).join('');
}

// ── BRIEF HOVER POPOVER ────────────────────────────────────────────────────
// Body-level for the same reason as #strip-comment-pop: .fps sets
// overflow:hidden for the plate look, so anything drawn inside the strip is
// clipped at its edge.
//
// Hover, not click — this is a read-only peek at text authored elsewhere. The
// close is deferred by a beat so the pointer can travel from the icon into the
// popover to scroll a long brief without it vanishing en route.

let _bpId = null;         // row id whose brief popover is open, or null
let _bpTimer = null;      // pending hide

function briefPopHTML(row){
  const txt = briefText(row);
  if(!txt) return `<div class="sbp-empty">No brief yet — click the icon to add one.</div>`;
  return `<div class="sbp-label">Project Brief</div>
    <div class="sbp-text">${esc(txt)}</div>`;
}

function openBriefPop(id){
  clearTimeout(_bpTimer); _bpTimer=null;
  const row=db.rows.find(r=>r.id===id); if(!row) return;
  const pop=document.getElementById('strip-brief-pop');
  const anchor=document.getElementById('brf-'+id);
  if(!pop||!anchor) return;
  _bpId=id;
  pop.innerHTML=briefPopHTML(row);
  pop.classList.add('open');
  pop.onmouseenter=()=>{ clearTimeout(_bpTimer); _bpTimer=null; };
  pop.onmouseleave=hideBriefPopSoon;
  positionBriefPop();
  window.addEventListener('resize',positionBriefPop);
  const lw=document.getElementById('list-wrap');
  if(lw) lw.addEventListener('scroll',positionBriefPop);
}

// Anchored under the icon, flipped above it when the strip sits low in the
// viewport, and clamped to the window on both axes — same rules as the comment
// popover, so the two never behave differently on the same strip.
function positionBriefPop(){
  if(!_bpId) return;
  const pop=document.getElementById('strip-brief-pop');
  const anchor=document.getElementById('brf-'+_bpId);
  if(!pop||!anchor) return;
  const r=anchor.getBoundingClientRect();
  const w=Math.min(460,Math.max(300,window.innerWidth-24));
  pop.style.width=w+'px';
  pop.style.left=Math.max(12,Math.min(r.left-8,window.innerWidth-w-12))+'px';
  const h=pop.offsetHeight;
  const roomBelow=window.innerHeight-r.bottom-14;
  pop.style.top=(roomBelow>=h||roomBelow>=r.top-14 ? r.bottom+7 : Math.max(12,r.top-h-7))+'px';
}

function hideBriefPopSoon(){
  clearTimeout(_bpTimer);
  _bpTimer=setTimeout(closeBriefPop,140);
}

function closeBriefPop(){
  clearTimeout(_bpTimer); _bpTimer=null;
  if(!_bpId) return;
  const pop=document.getElementById('strip-brief-pop');
  if(pop){ pop.classList.remove('open'); pop.innerHTML=''; pop.style.width=''; pop.onmouseenter=null; pop.onmouseleave=null; }
  window.removeEventListener('resize',positionBriefPop);
  const lw=document.getElementById('list-wrap');
  if(lw) lw.removeEventListener('scroll',positionBriefPop);
  _bpId=null;
}

// Clicking the icon opens the detail panel — the brief's one editing surface —
// and puts the caret in it, so the icon is a shortcut to the field rather than
// a second place to type the same text.
function openBriefEditor(id){
  closeBriefPop();
  openDetail(id);
  const ta=document.getElementById('dp-brief-input');
  if(ta){
    ta.scrollIntoView({block:'center'});
    ta.focus();
    ta.setSelectionRange(ta.value.length,ta.value.length);
  }
}

// Autosave. save() is already debounced 400ms, so calling it per keystroke
// collapses a burst of typing into one POST. Not routed through uf(): uf()
// re-renders on some fields and touches dp-meta, and neither is wanted while
// the caret is in the textarea. `brief` is in ACTIVITY_SKIP, so nothing is
// logged either way.
function saveBrief(id, val){
  const row=db.rows.find(r=>r.id===id); if(!row) return;
  const had=!!briefText(row);
  row.brief=val;
  save();
  // The icon only has two appearances, so it needs repainting only when the
  // brief crosses between empty and non-empty.
  if(had!==!!briefText(row)) refreshBriefIcon(id);
  const note=document.getElementById('dp-brief-status');
  if(note){
    note.textContent='Saved';
    note.classList.add('is-on');
    clearTimeout(note._t);
    note._t=setTimeout(()=>note.classList.remove('is-on'),1400);
  }
}

// ── STRIP COMMENTS ─────────────────────────────────────────────────────────
// The strip shows one line of the latest comment plus a count chip. Everything
// else — the full thread, the composer, edit and delete — lives in a popover.
//
// The popover is a single body-level element (#strip-comment-pop, in
// index.html) rather than markup inside each strip: .fps and .fps-fields both
// set overflow:hidden for the plate look, so anything drawn inside the strip
// gets clipped at the field seam. Same reason .date-popup / .status-menu are
// positioned fixed at body level.

// Row id whose popover is currently open, or null.
let _scId = null;

function stripCommentTitle(row){
  const last=latestComment(row);
  return esc(last ? last.text : 'Click to add a comment');
}

// The one-line readout in the strip. Height is deliberately fixed at one line:
// .fps-fields stretches every field to the tallest one, so a wrapping comment
// would grow the whole strip — the popover is where the full text is read.
function stripCommentPreviewHTML(row){
  const cs=row.comments||[];
  const last=cs[cs.length-1];
  // Noun voice, matching the other placeholders ("Due", "OE", "Tag") rather
  // than an instruction — the dotted underline already says it is fillable, and
  // "Click to add a comment…" was both the odd one out and wide enough to
  // overflow the slot on a narrow board.
  if(!last) return `<span class="fps-empty">Comment</span>`;
  const chip=cs.length>1
    ? `<span class="fps-comment-count" title="${cs.length} comments">${cs.length}</span>`
    : '';
  return `<span class="fps-comment-line">${esc(last.text)}</span>${chip}`;
}

// Thread inside the popover, below the composer: newest first, so the comment
// that matters most sits against the box you just typed in. Note this is the
// reverse of the detail panel's list.
//
// The ids and the indexes handed to the edit/delete handlers stay the *array*
// index, not the display position — row.comments is still stored oldest-first,
// and splicing by display position would delete the wrong comment.
function stripCommentListHTML(row){
  const cs=row.comments||[];
  if(!cs.length) return `<div class="scp-empty">No comments yet.</div>`;
  return cs.map((c,i)=>({c,i})).reverse().map(({c,i})=>`
    <div class="scp-row" id="scp-row-${i}">
      <div class="scp-row-text" ondblclick="A.editStripComment('${row.id}',${i})">${esc(c.text)}</div>
      <div class="scp-row-tools">
        <span class="scp-row-time" title="${esc(fmtAbsTime(c))}">${esc(fmtRelTime(c))}</span>
        <button class="scp-icon" title="Edit" aria-label="Edit comment" onclick="A.editStripComment('${row.id}',${i})">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2L6 12l-2.6.6.6-2.6 7.5-7.5z"/><path d="M10.5 3.5l2 2"/></svg>
        </button>
        <button class="scp-icon scp-icon-del" title="Delete" aria-label="Delete comment" onclick="A.delStripComment('${row.id}',${i})">✕</button>
      </div>
    </div>`).join('');
}

function openStripComment(id){
  const row=db.rows.find(r=>r.id===id); if(!row) return;
  const pop=document.getElementById('strip-comment-pop');
  const anchor=document.getElementById('fcp-'+id);
  if(!pop||!anchor) return;
  if(_scId&&_scId!==id) closeStripComment();
  _scId=id;
  pop.innerHTML=`
    <textarea class="scp-input" id="scp-input" rows="1"
      placeholder="Add a comment… (Enter to post)"></textarea>
    <div class="scp-list" id="scp-list">${stripCommentListHTML(row)}</div>`;
  pop.classList.add('open');
  const list=document.getElementById('scp-list');
  list.scrollTop=0;                 // newest first — the top is the live end
  const ta=document.getElementById('scp-input');
  ta.addEventListener('input',()=>autoGrow(ta));
  ta.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.shiftKey){
      e.preventDefault();
      if(ta.value.trim()){ stripPostComment(id,ta.value); ta.value=''; autoGrow(ta); }
    } else if(e.key==='Escape'){
      e.preventDefault(); e.stopPropagation(); closeStripComment();
    }
  });
  positionStripComment();
  ta.focus();
  document.addEventListener('mousedown',stripCommentAway,true);
  window.addEventListener('resize',positionStripComment);
  document.getElementById('list-wrap').addEventListener('scroll',positionStripComment);
}

// Anchored under the preview, flipped above it when the strip sits low in the
// viewport, and clamped to the window on both axes.
function positionStripComment(){
  if(!_scId) return;
  const pop=document.getElementById('strip-comment-pop');
  const anchor=document.getElementById('fcp-'+_scId);
  if(!pop||!anchor) return;
  const r=anchor.getBoundingClientRect();
  const w=Math.min(Math.max(r.width+26,320),460);
  pop.style.width=w+'px';
  pop.style.left=Math.max(12,Math.min(r.left-10,window.innerWidth-w-12))+'px';
  const h=pop.offsetHeight;
  const roomBelow=window.innerHeight-r.bottom-14;
  pop.style.top=(roomBelow>=h||roomBelow>=r.top-14 ? r.bottom+6 : Math.max(12,r.top-h-6))+'px';
}

function stripCommentAway(e){
  const pop=document.getElementById('strip-comment-pop');
  const anchor=_scId?document.getElementById('fcp-'+_scId):null;
  if(pop&&pop.contains(e.target)) return;
  if(anchor&&anchor.contains(e.target)) return;   // the preview toggles itself
  closeStripComment();
}

function closeStripComment(){
  if(!_scId) return;
  const pop=document.getElementById('strip-comment-pop');
  if(pop){ pop.classList.remove('open'); pop.innerHTML=''; pop.style.width=''; }
  document.removeEventListener('mousedown',stripCommentAway,true);
  window.removeEventListener('resize',positionStripComment);
  const lw=document.getElementById('list-wrap');
  if(lw) lw.removeEventListener('scroll',positionStripComment);
  _scId=null;
}

function autoGrow(ta){
  ta.style.height='auto';
  ta.style.height=Math.min(ta.scrollHeight,120)+'px';
}

// Posting used to call render(), which rebuilt every strip — that threw away
// the popover mid-conversation and cost a full relayout per comment. Only the
// three things a comment actually changes are repainted: the preview line, the
// signal-strength bars (they read the newest comment timestamp), and the open
// thread.
function refreshStripComment(id){
  const row=db.rows.find(r=>r.id===id); if(!row) return;
  const prev=document.getElementById('fcp-'+id);
  if(prev){
    prev.innerHTML=stripCommentPreviewHTML(row);
    const last=latestComment(row);
    prev.title=last?last.text:'Click to add a comment';
  }
  const strip=document.getElementById('fps-'+id);
  const bars=strip&&strip.querySelector('.sig-strength');
  if(bars) bars.outerHTML=signalBarsHTML(row);
  if(_scId===id){
    const list=document.getElementById('scp-list');
    if(list){ list.innerHTML=stripCommentListHTML(row); list.scrollTop=0; }
    positionStripComment();
  }
  if(ui.detailId===id) openDetail(id);
}

function stripPostComment(id, txt){
  const row=db.rows.find(r=>r.id===id); if(!row||!txt.trim())return;
  if(!row.comments) row.comments=[];
  row.comments.push({author:'Willis',at:new Date().toISOString(),text:txt.trim()});
  save();
  refreshStripComment(id);
}

function editStripComment(id, idx){
  const row=db.rows.find(r=>r.id===id);
  if(!row||!row.comments||!row.comments[idx]) return;
  const holder=document.querySelector(`#scp-row-${idx} .scp-row-text`);
  if(!holder) return;
  holder.parentElement.classList.add('editing');
  holder.innerHTML=`<textarea class="scp-edit"></textarea>`;
  const ta=holder.firstElementChild;
  ta.value=row.comments[idx].text;
  ta.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.shiftKey){ e.preventDefault(); saveStripCommentEdit(id,idx,ta.value); }
    else if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); exitStripCommentEdit(id,idx); }
  });
  ta.addEventListener('blur',()=>saveStripCommentEdit(id,idx,ta.value));
  autoGrow(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length,ta.value.length);
}

// `at` is left alone on purpose: it is when the comment was made, and the
// signal bars key off it. Fixing a typo shouldn't refresh a stale project.
function saveStripCommentEdit(id, idx, txt){
  const row=db.rows.find(r=>r.id===id);
  if(!row||!row.comments||!row.comments[idx]) return;
  if(txt.trim()&&txt.trim()!==row.comments[idx].text){
    row.comments[idx].text=txt.trim();
    save();
  }
  exitStripCommentEdit(id,idx);
}

// Leaves edit mode by patching this one row's text back in, never by rebuilding
// the list. The usual way out is blur — and blur fires on mousedown, so a
// rebuild here would tear out the delete button the user is mid-click on and
// the click would land on nothing.
function exitStripCommentEdit(id, idx){
  const row=db.rows.find(r=>r.id===id);
  const c=row&&row.comments&&row.comments[idx];
  const rowEl=document.getElementById('scp-row-'+idx);
  if(!c||!rowEl) return;
  rowEl.classList.remove('editing');
  const holder=rowEl.querySelector('.scp-row-text');
  if(holder) holder.textContent=c.text;
  const prev=document.getElementById('fcp-'+id);
  if(prev&&idx===row.comments.length-1){
    prev.innerHTML=stripCommentPreviewHTML(row);
    prev.title=c.text;
  }
  positionStripComment();
}

function delStripComment(id, idx){
  const row=db.rows.find(r=>r.id===id);
  if(!row||!row.comments||!row.comments[idx]) return;
  row.comments.splice(idx,1);
  save();
  refreshStripComment(id);
}

function postComment(id){
  const row=db.rows.find(r=>r.id===id); if(!row)return;
  const txt=document.getElementById('dp-comment-input').value.trim(); if(!txt)return;
  if(!row.comments) row.comments=[];
  row.comments.push({author:'Willis',at:new Date().toISOString(),text:txt});
  document.getElementById('dp-comment-input').value='';
  save(); render(); openDetail(id);
}

function delComment(id,idx){
  const row=db.rows.find(r=>r.id===id); if(!row||!row.comments)return;
  row.comments.splice(idx,1);
  save(); render(); openDetail(id);
}

// Register on the app bus so other modules + inline handlers can reach these.
register({ getChildren, latestComment, render, briefIconHTML, openBriefPop, hideBriefPopSoon, closeBriefPop, openBriefEditor, saveBrief, toggleSection, toggleLinkEdit, setPanel, panelOpen, toggleStripPanel, toggleParent, setStatus, cycleStatus, toggleField, toggleBranding, toggleTag, uf, deleteRow, openDetail, closeDetail, renderComments, stripPostComment, openStripComment, closeStripComment, editStripComment, saveStripCommentEdit, delStripComment, postComment, delComment });
