// Runs inside a signed-in ClassReach tab (https://carolinahybrid.classreach.com/...).
// Read-only on ClassReach. Builds:
//   window.__sync.agenda  - TSV of agenda rows not yet in the dashboard sheet (Sheet1)
//   window.__sync.missing - TSV for the "Missing" tab (header included)
// and returns a short JSON summary. Read results with: window.__sync.agenda.slice(a, b)
(async () => {
  const SHEET_ID = '1joCg9NZiCzTPAhiIt-LXiT6UVVnTzL19788BVZ1JqA4';
  if (/\/login/i.test(location.pathname)) return JSON.stringify({ error: 'SIGNED_OUT' });

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const mdy = d => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
  const stamp = `${iso(today)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const clean = t => {
    if (!t) return '';
    const el = document.createElement('div');
    el.innerHTML = String(t).replace(/<\s*(br|\/p|\/li|\/div)\s*\/?>/gi, '\n');
    return el.innerText.split('\n').map(s => s.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 400);
  };
  const cell = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // ---------- Agenda: this week and next week ----------
  const monday = new Date(today); monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const weeks = [monday, new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7)];
  const fresh = []; const names = {};
  for (const wk of weeks) {
    const r = await fetch(`/Agenda/GetAgendaForWeek?weekDate=${iso(wk)}&isSingleColumn=false&viewMode=Week`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) return JSON.stringify({ error: 'SIGNED_OUT' });
    const j = await r.json();
    (j.UserInfos || []).forEach(u => names[String(u.UserID).toLowerCase()] = u.Name);
    for (const day of j.DatedAgendaLists || []) for (const u of day.UserAgendaLists || []) for (const it of u.AgendaItems || []) {
      if (!it.DueDate || !it.Name) continue;
      const [y, m, d] = it.DueDate.slice(0, 10).split('-').map(Number);
      fresh.push({ date: new Date(y, m - 1, d), student: u.UserName, subject: (it.AgendaSource || 'General').trim(), name: it.Name.trim(), details: clean(it.Description) });
    }
  }

  // What the dashboard sheet already has (read through its view-only link)
  const csv = await (await fetch(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Sheet1`)).text();
  const rows = []; { let row = [], c = '', q = false;
    for (let i = 0; i < csv.length; i++) { const ch = csv[i];
      if (q) { if (ch === '"' && csv[i + 1] === '"') { c += '"'; i++; } else if (ch === '"') q = false; else c += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { row.push(c); c = ''; } else if (ch === '\n') { row.push(c); rows.push(row); row = []; c = ''; } else if (ch !== '\r') c += ch; }
    if (c || row.length) { row.push(c); rows.push(row); } }
  const toKeyDate = s => { const m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${pad(m[1])}-${pad(m[2])}` : String(s).slice(0, 10); };
  const have = new Set(rows.slice(1).map(r => [toKeyDate(r[1]), norm(r[2]), norm(r[3]), norm(r[4])].join('|')));
  const seen = new Set();
  const newRows = fresh.filter(t => {
    const k = [iso(t.date), norm(t.student), norm(t.subject), norm(t.name)].join('|');
    if (have.has(k) || seen.has(k)) return false; seen.add(k); return true;
  }).sort((a, b) => a.date - b.date);

  // ---------- Missing work from every class gradebook ----------
  const home = new DOMParser().parseFromString(await (await fetch('/')).text(), 'text/html');
  const sections = {};
  for (const a of home.querySelectorAll('a[href*="/Students/"][href*="/Sections/"]')) {
    const m = a.getAttribute('href').match(/Students\/([0-9a-f-]{36})\/Sections\/([0-9a-f-]{36})/i);
    if (!m) continue;
    const name = (a.textContent.trim().split('\n')[0] || '').replace(/\s*\(.*$/, '').trim();
    const key = m[1].toLowerCase() + '|' + m[2].toLowerCase();
    if (!sections[key] || name.length > sections[key].length) sections[key] = name;
  }
  // Fuller class names, taken from the agenda (e.g. "Algebra" -> "Algebra 1")
  const fullNames = {}; fresh.forEach(t => { const c = t.subject.split(':')[0].trim(); fullNames[norm(t.student) + '|' + c.replace(/\s+\d+$/, '').toLowerCase()] = c; });
  const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const startYear = today.getMonth() >= 6 ? today.getFullYear() : today.getFullYear() - 1;
  const entries = [];
  for (const key of Object.keys(sections)) {
    const [sid, secid] = key.split('|');
    let section = sections[key].replace(/\s+\d+$/, '').trim();
    if (/lunch|recess|chapel/i.test(section)) continue;
    const student = names[sid] || sid.slice(0, 6);
    section = fullNames[norm(student) + '|' + section.toLowerCase()] || section;
    const g = new DOMParser().parseFromString(await (await fetch(`/Students/${sid}/Sections/${secid}/Grades`)).text(), 'text/html');
    g.querySelectorAll('.category').forEach(cat => {
      const h = cat.cloneNode(true); h.querySelector('.grades-table')?.remove();
      const category = h.textContent.replace(/\s+/g, ' ').trim().split(/\s[–-]\s|\(/)[0].trim();
      cat.querySelectorAll('.entry-row:not(.unit-average)').forEach(r => {
        const cols = [...r.children].filter(c => c.classList.contains('columns'));
        const sp = [...r.querySelectorAll('.grade-name > span')].filter(s => !s.classList.contains('hasNewNotification'));
        const name = sp.length ? sp[sp.length - 1].textContent.trim() : '';
        if (name) entries.push({ student, section, category, name,
          grade: (cols[1]?.textContent || '').replace(/\s+/g, ' ').trim(), due: (cols[2]?.textContent || '').trim(),
          comment: (cols[3]?.textContent || '').replace(/\s+/g, ' ').trim() });
      });
    });
  }
  const nk = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const gkey = e => e.student + '|' + e.section + '|' + nk(e.name);
  const graded = new Set(entries.filter(e => /^\s*\d/.test(e.grade)).map(gkey));
  const PW = /project|test|exam|quiz|essay|paper|report|presentation|lab/i;
  const out = []; const dup = new Set();
  for (const e of entries) {
    if (!e.grade.includes('/') || /^((non )?honors:\s*)?(class )?participation$/i.test(e.category.trim())) continue;   // participation-only categories
    const m = e.due.match(/([A-Z][a-z]{2})\s+(\d+)/); if (!m || !(m[1] in MON)) continue;
    const mo = MON[m[1]]; const d = new Date(mo >= 6 ? startYear : startYear + 1, mo, +m[2]);
    const days = Math.round((d - today) / 864e5);
    const left = e.grade.split('/')[0].trim();
    let type = null;
    if (left === '') { if (graded.has(gkey(e))) continue; if (days < 0) type = 'Missing'; else if (days <= 30) type = 'Upcoming'; }
    else if (parseFloat(left) === 0) type = 'Zero';
    if (!type || dup.has(type + gkey(e))) continue; dup.add(type + gkey(e));
    out.push([type, PW.test(e.category + ' ' + e.name) ? 'Project/Test' : 'Assignment', e.student, e.section,
      e.category.replace(/^(NON )?HONORS:\s*/i, ''), e.name, iso(d), e.grade, days, /^none$/i.test(e.comment) ? '' : e.comment.slice(0, 300), stamp]);
  }
  const order = { Missing: 0, Zero: 1, Upcoming: 2 };
  out.sort((a, b) => order[a[0]] - order[b[0]] || a[6].localeCompare(b[6]) || a[2].localeCompare(b[2]));

  window.__sync = {
    agenda: newRows.map(t => ['FALSE', mdy(t.date), t.student, t.subject, t.name, t.details].map(cell).join('\t')).join('\n'),
    missing: [['Type', 'Kind', 'Student', 'Class', 'Category', 'Assignment', 'Due Date', 'Grade', 'Days', 'Teacher Comment', 'Last Checked'], ...out].map(r => r.map(cell).join('\t')).join('\n'),
  };
  return JSON.stringify({ ok: true, stamp, newAgendaRows: newRows.length, agendaChars: window.__sync.agenda.length,
    missingRows: out.length, missingChars: window.__sync.missing.length,
    counts: { Missing: out.filter(r => r[0] === 'Missing').length, Zero: out.filter(r => r[0] === 'Zero').length, Upcoming: out.filter(r => r[0] === 'Upcoming').length } });
})()
