/**
 * Chores helper for the Bostic family chore page (chores.html).
 *
 * It lets the chore page save changes to the "Chores", "Extra Jobs" and
 * "Chore Checks" tabs of the dashboard sheet.
 *
 * Kids can't check off a chore themselves. They send a photo for a parent to
 * sign off ("Chore Checks" tab, photos go in a private "Chore photos" Drive
 * folder), or a parent enters the PIN and checks it off. Checking chores,
 * signing off photos, setting points, approving jobs, giving bonuses and
 * starting a new week all need the parent PIN, which is checked here, not in
 * the web page. Kids can still sign up for extra jobs.
 *
 * One-time setup (about 5 minutes):
 *   1. Go to https://script.google.com and click "New project".
 *   2. Delete the sample code, paste this whole file, and name the project "Chores helper".
 *   3. Change PARENT_PIN below to the PIN you want. (This copy stays private in your
 *      Google account; the copy on GitHub keeps the placeholder.)
 *   4. Click Deploy > New deployment > gear icon > Web app.
 *        Execute as: Me
 *        Who has access: Anyone
 *      Click Deploy, allow access when Google asks, and copy the Web app URL (ends in /exec).
 *   5. Put that URL in chores.html (CHORES_API_URL), or send it to Claude to add.
 *   6. Run installMondayReset once (pick it in the function menu, click Run). Every
 *      Sunday at 11 PM it saves each kid's week (points and TV minutes) on the
 *      "Screen Time" tab, then unchecks every chore box for the new week.
 *
 * If you change this code later: Deploy > Manage deployments > pencil icon >
 * Version: New version > Deploy. The URL stays the same. If Google asks for
 * permission again (for example to save photos in Drive), allow it.
 *
 * IMPORTANT: this must be its own project from script.google.com/create, not the
 * project attached to the spreadsheet (that one runs the school dashboard).
 */

const SHEET_ID = '1joCg9NZiCzTPAhiIt-LXiT6UVVnTzL19788BVZ1JqA4';
const PARENT_PIN = 'SET-YOUR-PIN';
const KIDS = ['John', 'MaryKathryn', 'Briggs', 'Mack', 'LylaJane'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const CHORES_TAB = 'Chores';
const CHORES_DAY_ROW = 3;       // row with Mon, Tue, ... over each Who/Done pair
const CHORES_FIRST_ROW = 5;
const CHORES_LAST_ROW = 200;

const JOBS_TAB = 'Extra Jobs';
const JOBS_FIRST_ROW = 5;
const JOBS_LAST_ROW = 300;
// Extra Jobs columns: A Date, B Kid, C Extra job, D Points, E Status, F Notes
const JOB_COL = { date: 1, kid: 2, job: 3, points: 4, status: 5, notes: 6 };
const STATUSES = ['Signed up', 'Done', 'Approved'];
// Rewards table: kid names in H9:H13, "Bonuses given" in column L
const REWARDS_FIRST_ROW = 9, REWARDS_LAST_ROW = 13, REWARDS_KID_COL = 8, BONUS_GIVEN_COL = 12;

const CHECKS_TAB = 'Chore Checks';
// Chore Checks columns: A Submitted, B Week of, C Chores row, D Day, E Chore, F Kid,
// G Photo file ID, H Status (Waiting / Approved / Sent back), I Parent note, J Reviewed
const CHECK_COL = { submitted: 1, week: 2, row: 3, day: 4, chore: 5, kid: 6, photo: 7, status: 8, note: 9, reviewed: 10 };
const PHOTO_FOLDER = 'Chore photos';
const SETTINGS_TAB = 'Kid Settings';   // A Kid, B Emoji

// "Screen Time" tab: settings in A:B, one row per kid per week in D:M, TV time used in O:R.
const SCREEN_TAB = 'Screen Time';
const SCREEN_SET = { perPoint: 2, maxWeek: 3, carryMax: 4, dayBonus: 5, goal: 6, reward: 7 };   // rows of column B
const REWARD_CHOICES = 'B8:B12';
const HIST_COL = 4;    // D: Week of, Kid, Points, Points possible, Share, TV minutes earned, Carried in, Minutes used, Carried to next week, Family goal met
const USED_COL = 15;   // O: Date, Kid, Minutes used, Note
const MAX_PHOTO_CHARS = 3000000;   // about 2 MB of picture

function doGet() {
  return reply({ ok: true, service: 'chores-helper', kids: KIDS });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return reply({ ok: false, error: 'Bad request' });
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return reply({ ok: false, error: 'Busy, try again' });
  try {
    return reply(handle(body));
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function handle(b) {
  const parentActions = ['approve', 'setStatus', 'deleteJob', 'giveBonus', 'resetWeek', 'checkPin',
    'setChore', 'approveCheck', 'sendBack', 'getPhoto', 'logScreen', 'setFamilyReward'];
  if (parentActions.indexOf(b.action) !== -1) {
    if (PARENT_PIN === 'SET-YOUR-PIN') throw new Error('Set PARENT_PIN in the Chores helper script first');
    if (String(b.pin || '') !== PARENT_PIN) throw new Error('Wrong PIN');
  }
  const ss = SpreadsheetApp.openById(SHEET_ID);

  switch (b.action) {
    case 'ping':
      return { ok: true };
    case 'checkPin':
      return { ok: true };

    case 'setChore': {
      const sh = ss.getSheetByName(CHORES_TAB);
      const row = toRow(b.row, CHORES_FIRST_ROW, CHORES_LAST_ROW);
      const col = choreDoneColumn(sh, b.day);
      if (!String(sh.getRange(row, 1).getValue()).trim()) throw new Error('No chore on that row');
      sh.getRange(row, col).setValue(b.done === true);
      // A parent checking it off also settles any photo waiting for that box.
      closeWaiting(ss, row, Number(b.day), b.done === true ? 'Approved' : 'Sent back', b.done === true ? 'Checked by a parent' : '');
      return { ok: true };
    }

    case 'submitCheck': {
      const sh = ss.getSheetByName(CHORES_TAB);
      const row = toRow(b.row, CHORES_FIRST_ROW, CHORES_LAST_ROW);
      const day = Number(b.day);
      const cols = dayColumns(sh).find(x => x.day === day);
      if (!cols) throw new Error('Unknown day');
      const kid = checkKid(b.kid);
      const chore = String(sh.getRange(row, 1).getValue()).trim();
      if (!chore) throw new Error('No chore on that row');
      if (String(sh.getRange(row, cols.who).getDisplayValue()).trim() !== kid) throw new Error('That chore is not on ' + kid + "'s list that day");
      if (sh.getRange(row, cols.done).getValue() === true) throw new Error('That chore is already checked off');
      const photo = String(b.photo || '');
      const m = photo.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+\/=]+)$/);
      if (!m) throw new Error('Take a photo first');
      if (photo.length > MAX_PHOTO_CHARS) throw new Error('That photo is too big');
      const blob = Utilities.newBlob(Utilities.base64Decode(m[2]), 'image/' + m[1],
        Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HHmm') + ' ' + kid + ' - ' + chore + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]));
      const file = photoFolder().createFile(blob);
      const log = checksSheet(ss);
      const waiting = findWaiting(log, row, day);
      const values = [new Date(), weekKey(), row, DAYS[day], chore, kid, file.getId(), 'Waiting', '', ''];
      if (waiting) {
        const old = String(log.getRange(waiting, CHECK_COL.photo).getValue());
        if (old) try { DriveApp.getFileById(old).setTrashed(true); } catch (err) {}
        log.getRange(waiting, 1, 1, values.length).setValues([values]);
      } else {
        log.appendRow(values);
      }
      return { ok: true };
    }

    case 'approveCheck':
    case 'sendBack': {
      const log = checksSheet(ss);
      const r = toRow(b.check, 2, log.getLastRow());
      const v = log.getRange(r, 1, 1, 10).getValues()[0];
      if (v[CHECK_COL.status - 1] !== 'Waiting') throw new Error('That sign-off was already handled');
      if (b.action === 'approveCheck') {
        const sh = ss.getSheetByName(CHORES_TAB);
        const row = Number(v[CHECK_COL.row - 1]), day = DAYS.indexOf(String(v[CHECK_COL.day - 1]));
        if (String(sh.getRange(row, 1).getValue()).trim() !== String(v[CHECK_COL.chore - 1])) {
          throw new Error('The chore list changed since this was sent. Check it off on the board instead.');
        }
        sh.getRange(row, choreDoneColumn(sh, day)).setValue(true);
      }
      log.getRange(r, CHECK_COL.status, 1, 3).setValues([[b.action === 'approveCheck' ? 'Approved' : 'Sent back', clean(b.note, 200), new Date()]]);
      return { ok: true };
    }

    case 'logScreen': {
      const kid = checkKid(b.kid);
      const mins = Number(b.minutes);
      if (!Number.isInteger(mins) || mins < 1 || mins > 240) throw new Error('Minutes must be a whole number from 1 to 240');
      const sh = ss.getSheetByName(SCREEN_TAB);
      if (!sh) throw new Error('The Screen Time tab is missing');
      const col = sh.getRange(2, USED_COL, sh.getMaxRows() - 1, 1).getValues();
      const i = col.findIndex(r => r[0] === '' || r[0] === null);
      if (i === -1) throw new Error('The TV time log is full');
      sh.getRange(i + 2, USED_COL, 1, 4).setValues([[new Date(), kid, mins, clean(b.note, 100)]]);
      return { ok: true };
    }

    case 'setFamilyReward': {
      const sh = ss.getSheetByName(SCREEN_TAB);
      const choices = sh.getRange(REWARD_CHOICES).getValues().map(r => String(r[0]).trim()).filter(String);
      const reward = String(b.reward || '').trim();
      if (choices.indexOf(reward) === -1) throw new Error('Pick one of the reward choices');
      sh.getRange(SCREEN_SET.reward, 2).setValue(reward);
      return { ok: true };
    }

    case 'setAvatar': {
      const kid = checkKid(b.kid);
      const emoji = String(b.emoji || '').trim();
      // Emoji only: short, and no letters, digits or markup.
      if (emoji && (emoji.length > 16 || /[A-Za-z0-9<>&"'=]/.test(emoji))) throw new Error('Pick an emoji from the list');
      let sh = ss.getSheetByName(SETTINGS_TAB);
      if (!sh) { sh = ss.insertSheet(SETTINGS_TAB); sh.appendRow(['Kid', 'Emoji']); }
      const n = Math.max(sh.getLastRow() - 1, 0);
      const names = n ? sh.getRange(2, 1, n, 1).getValues().map(r => String(r[0]).trim()) : [];
      const i = names.indexOf(kid);
      if (i === -1) sh.appendRow([kid, emoji]); else sh.getRange(i + 2, 2).setValue(emoji);
      return { ok: true };
    }

    case 'getPhoto': {
      const log = checksSheet(ss);
      const r = toRow(b.check, 2, log.getLastRow());
      const id = String(log.getRange(r, CHECK_COL.photo).getValue());
      if (!id) throw new Error('No photo for that one');
      const blob = DriveApp.getFileById(id).getBlob();
      return { ok: true, photo: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
    }

    case 'resetWeek': {
      resetChecks();
      return { ok: true };
    }

    case 'signUp': {
      const kid = checkKid(b.kid);
      const job = clean(b.job, 120);
      if (!job) throw new Error('Type the job you want to do');
      const sh = ss.getSheetByName(JOBS_TAB);
      const jobs = sh.getRange(JOBS_FIRST_ROW, JOB_COL.job, JOBS_LAST_ROW - JOBS_FIRST_ROW + 1, 1).getValues();
      const i = jobs.findIndex(r => !String(r[0]).trim());
      if (i === -1) throw new Error('The Extra Jobs list is full');
      const row = JOBS_FIRST_ROW + i;
      const today = new Date();
      sh.getRange(row, JOB_COL.date, 1, 6).setValues([[
        new Date(today.getFullYear(), today.getMonth(), today.getDate()), kid, job, '', 'Signed up', clean(b.notes, 200)
      ]]);
      return { ok: true, row: row };
    }

    case 'markDone':
    case 'withdraw': {
      const sh = ss.getSheetByName(JOBS_TAB);
      const row = toRow(b.row, JOBS_FIRST_ROW, JOBS_LAST_ROW);
      const vals = sh.getRange(row, 1, 1, 6).getValues()[0];
      if (String(vals[JOB_COL.kid - 1]) !== checkKid(b.kid)) throw new Error('That job belongs to someone else');
      const status = String(vals[JOB_COL.status - 1]);
      if (b.action === 'markDone') {
        if (status !== 'Signed up') throw new Error('Only a signed-up job can be marked done');
        sh.getRange(row, JOB_COL.status).setValue('Done');
      } else {
        if (status === 'Approved') throw new Error('An approved job can only be removed by a parent');
        sh.getRange(row, 1, 1, 6).clearContent();
      }
      return { ok: true };
    }

    case 'approve':
    case 'setStatus': {
      const sh = ss.getSheetByName(JOBS_TAB);
      const row = toRow(b.row, JOBS_FIRST_ROW, JOBS_LAST_ROW);
      if (!String(sh.getRange(row, JOB_COL.job).getValue()).trim()) throw new Error('No job on that row');
      const status = b.action === 'approve' ? 'Approved' : String(b.status || '');
      if (STATUSES.indexOf(status) === -1) throw new Error('Unknown status');
      if (b.points !== undefined && b.points !== null && b.points !== '') {
        const pts = Number(b.points);
        if (!isFinite(pts) || pts < 0 || pts > 1000) throw new Error('Points must be a number from 0 to 1000');
        sh.getRange(row, JOB_COL.points).setValue(pts);
      }
      if (status === 'Approved' && sh.getRange(row, JOB_COL.points).getValue() === '') {
        throw new Error('Give the job some points before approving it');
      }
      sh.getRange(row, JOB_COL.status).setValue(status);
      return { ok: true };
    }

    case 'deleteJob': {
      const sh = ss.getSheetByName(JOBS_TAB);
      const row = toRow(b.row, JOBS_FIRST_ROW, JOBS_LAST_ROW);
      sh.getRange(row, 1, 1, 6).clearContent();
      return { ok: true };
    }

    case 'giveBonus': {
      const kid = checkKid(b.kid);
      const sh = ss.getSheetByName(JOBS_TAB);
      const n = REWARDS_LAST_ROW - REWARDS_FIRST_ROW + 1;
      const names = sh.getRange(REWARDS_FIRST_ROW, REWARDS_KID_COL, n, 1).getValues().map(r => String(r[0]).trim());
      const i = names.indexOf(kid);
      if (i === -1) throw new Error(kid + ' is not in the rewards table');
      const cell = sh.getRange(REWARDS_FIRST_ROW + i, BONUS_GIVEN_COL);
      cell.setValue((Number(cell.getValue()) || 0) + 1);
      return { ok: true };
    }
  }
  throw new Error('Unknown action');
}

function checksSheet(ss) {
  let sh = ss.getSheetByName(CHECKS_TAB);
  if (!sh) {
    sh = ss.insertSheet(CHECKS_TAB);
    sh.appendRow(['Submitted', 'Week of', 'Chores row', 'Day', 'Chore', 'Kid', 'Photo file ID', 'Status', 'Parent note', 'Reviewed']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function findWaiting(log, row, day) {
  const n = log.getLastRow() - 1;
  if (n < 1) return 0;
  const vals = log.getRange(2, 1, n, 10).getValues();
  const wk = weekKey();
  for (let i = vals.length - 1; i >= 0; i--) {
    const v = vals[i];
    if (String(v[CHECK_COL.week - 1]) === wk && Number(v[CHECK_COL.row - 1]) === row &&
        String(v[CHECK_COL.day - 1]) === DAYS[day] && v[CHECK_COL.status - 1] === 'Waiting') return i + 2;
  }
  return 0;
}

function closeWaiting(ss, row, day, status, note) {
  const log = ss.getSheetByName(CHECKS_TAB);
  if (!log) return;
  const r = findWaiting(log, row, day);
  if (r) log.getRange(r, CHECK_COL.status, 1, 3).setValues([[status, note, new Date()]]);
}

// Monday of this week as text, e.g. 2026-12-07 (the chore page works it out the same way).
function weekKey() {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  return Utilities.formatDate(monday, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function photoFolder() {
  const it = DriveApp.getFoldersByName(PHOTO_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(PHOTO_FOLDER);
}

/**
 * Saves each kid's week on the Screen Time tab (points, TV minutes earned, carried in,
 * used, carried over, family goal), then unchecks every chore box.
 * Used by "Start a new week" and the Sunday-night trigger.
 */
function resetChecks() {
  try { closeWeek(); } catch (err) { console.error('closeWeek failed: ' + err); }
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(CHORES_TAB);
  const n = CHORES_LAST_ROW - CHORES_FIRST_ROW + 1;
  dayColumns(sh).forEach(c => {
    const range = sh.getRange(CHORES_FIRST_ROW, c.done, n, 1);
    const vals = range.getValues().map(r => [r[0] === true ? false : r[0]]);
    range.setValues(vals);
  });
}

/**
 * Run once from the editor. Every Sunday between 11 PM and midnight it saves the week
 * and unchecks all chore boxes. (Sunday night, before the weekly rotations move on.)
 */
function installMondayReset() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'resetChecks')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('resetChecks').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(23).create();
}

/** Works out each kid's points and TV minutes for the week and writes them to the Screen Time tab. */
function closeWeek() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const chores = ss.getSheetByName(CHORES_TAB), st = ss.getSheetByName(SCREEN_TAB);
  if (!st) return;
  const set = st.getRange(1, 2, 8, 1).getValues().map(r => r[0]);
  // Blank minutes-per-point: TV minutes are the share of the week's points done (rounded down to 5).
  const perPoint = Number(set[SCREEN_SET.perPoint - 1]) || 0, maxWeek = Number(set[SCREEN_SET.maxWeek - 1]) || 60;
  const carryMax = Number(set[SCREEN_SET.carryMax - 1]) || 0, dayBonus = Number(set[SCREEN_SET.dayBonus - 1]) || 0;
  const goal = Number(set[SCREEN_SET.goal - 1]) || 0.9;

  // Which week is closing: Monday's run (a late "Start a new week") closes last week.
  const now = new Date();
  const back = now.getDay() === 1 ? 7 : (now.getDay() + 6) % 7;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
  const key = Utilities.formatDate(start, Session.getScriptTimeZone(), 'yyyy-MM-dd');

  // Points from the Chores tab
  const cols = dayColumns(chores);
  const head = chores.getRange(CHORES_DAY_ROW + 1, 1, 1, chores.getLastColumn()).getValues()[0].map(v => String(v).trim().toLowerCase());
  const ptsCol = head.indexOf('points');
  const last = Math.min(chores.getLastRow(), CHORES_LAST_ROW);
  const grid = chores.getRange(CHORES_FIRST_ROW, 1, last - CHORES_FIRST_ROW + 1, chores.getLastColumn());
  const vals = grid.getValues(), shown = grid.getDisplayValues();
  const tally = {};
  KIDS.forEach(k => tally[k] = { earned: 0, possible: 0, days: cols.map(() => ({ has: false, all: true })) });
  vals.forEach((r, i) => {
    if (!String(r[0]).trim()) return;
    const pts = ptsCol >= 0 && r[ptsCol] !== '' ? Number(r[ptsCol]) || 0 : 1;
    cols.forEach(c => {
      const who = String(shown[i][c.who - 1]).trim();
      if (!tally[who]) return;
      const t = tally[who], done = r[c.done - 1] === true;
      t.possible += pts; if (done) t.earned += pts;
      t.days[c.day].has = true; if (!done) t.days[c.day].all = false;
    });
  });
  KIDS.forEach(k => tally[k].days.forEach(d => { if (d.has) { tally[k].possible += dayBonus; if (d.all) tally[k].earned += dayBonus; } }));

  // Carried in (last saved week) and TV time used this week
  const hist = st.getRange(2, HIST_COL, st.getMaxRows() - 1, 10).getValues();
  const carryIn = {};
  hist.forEach(h => { const wk = String(h[0]); if (wk && wk < key && tally[h[1]] !== undefined) {
    if (!carryIn[h[1]] || carryIn[h[1]].wk < wk) carryIn[h[1]] = { wk, mins: Number(h[8]) || 0 }; } });
  const used = {};
  st.getRange(2, USED_COL, st.getMaxRows() - 1, 3).getValues().forEach(u => {
    if (u[0] instanceof Date && u[0] >= start && u[0] < end && tally[u[1]] !== undefined) used[u[1]] = (used[u[1]] || 0) + (Number(u[2]) || 0);
  });

  const share = k => tally[k].possible ? tally[k].earned / tally[k].possible : 1;
  const met = KIDS.every(k => !tally[k].possible || share(k) >= goal) ? 'Yes' : 'No';
  const rows = KIDS.map(k => {
    const t = tally[k], cin = carryIn[k] ? carryIn[k].mins : 0, u = used[k] || 0;
    const earnedMin = perPoint ? Math.min(maxWeek, t.earned * perPoint)
      : t.possible ? Math.floor(maxWeek * t.earned / t.possible / 5) * 5 : 0;
    return [key, k, t.earned, t.possible, share(k), earnedMin, cin, u, Math.min(carryMax, Math.max(0, earnedMin + cin - u)), met];
  });

  // Replace this week's rows if it was already saved, otherwise add after the last saved week.
  let at = hist.findIndex(h => String(h[0]) === key);
  if (at === -1) { at = hist.findIndex(h => !String(h[0])); }
  if (at === -1) throw new Error('The Screen Time history is full');
  st.getRange(at + 2, HIST_COL, rows.length, 10).setValues(rows);
}

function dayColumns(sh) {
  const width = sh.getLastColumn();
  const labels = sh.getRange(CHORES_DAY_ROW, 1, 1, width).getValues()[0];
  const cols = [];
  labels.forEach((v, i) => {
    const d = DAYS.indexOf(String(v).trim());
    if (d !== -1) cols.push({ day: d, who: i + 1, done: i + 2 });
  });
  if (cols.length !== 7) throw new Error('Could not find Mon to Sun in row ' + CHORES_DAY_ROW + ' of the Chores tab');
  return cols;
}

function choreDoneColumn(sh, day) {
  const d = Number(day);
  const c = dayColumns(sh).find(x => x.day === d);
  if (!c) throw new Error('Unknown day');
  return c.done;
}

function toRow(v, min, max) {
  const r = Number(v);
  if (!Number.isInteger(r) || r < min || r > max) throw new Error('Bad row');
  return r;
}

function checkKid(name) {
  const k = String(name || '').trim();
  if (KIDS.indexOf(k) === -1) throw new Error('Pick a name');
  return k;
}

// Keeps typed text short and stops it being read as a formula.
function clean(s, max) {
  return String(s || '').replace(/[\r\n\t]+/g, ' ').trim().replace(/^[=+\-@]+/, '').slice(0, max);
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
