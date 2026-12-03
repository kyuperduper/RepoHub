/**
 * ============================================================
 *  RepoHub — Google Sheets 미니 DB (Google Apps Script)
 * ============================================================
 *  사용법
 *   1. Google 스프레드시트를 새로 만든다.
 *   2. 확장 프로그램 → Apps Script 를 열고, 편집기의 내용을 모두 지운 뒤
 *      이 파일 전체를 붙여넣고 저장한다. (⌘/Ctrl + S)
 *   3. 배포 → 새 배포 → 유형 "웹 앱"
 *        · 다음 사용자로 실행: 나
 *        · 액세스 권한: 모든 사용자
 *      으로 배포하고, 웹 앱 URL(…/exec)을 복사해 RepoHub 설정에 붙여넣는다.
 *
 *  API
 *   GET  ?action=ping   → { ok, app, version, sheet, count, serverTime }
 *   GET  ?action=list   → { ok, items: [{repoKey,status,pinned,note,updatedAt}] }
 *   POST { op:"upsert",     item:{repoKey,status,pinned,note,updatedAt} }
 *   POST { op:"upsertMany", items:[…] }
 *   POST { op:"delete",     repoKey:"owner/repo" }
 *
 *  저장 위치: 같은 스프레드시트의 "notes" 시트 (없으면 자동 생성)
 *  columns: repoKey | status | pinned | note | updatedAt
 * ============================================================
 */

var SHEET_NAME = 'notes';
var HEADERS = ['repoKey', 'status', 'pinned', 'note', 'updatedAt'];
var VERSION = '1.0.0';
var MAX_ITEMS_PER_CALL = 2000;
var MAX_NOTE_LENGTH = 45000;
var STATUS_IDS = ['todo', 'doing', 'review', 'done', 'hold', ''];

/* ------------------------------------------------------------
 *  GET
 * ---------------------------------------------------------- */
function doGet(e) {
  try {
    var action = getParam_(e, 'action') || 'list';

    if (action === 'ping') {
      var sheet = getSheet_();
      return json_({
        ok: true,
        app: 'RepoHub',
        version: VERSION,
        sheet: sheet.getName(),
        count: countRows_(sheet),
        serverTime: new Date().toISOString()
      });
    }

    if (action === 'list') {
      var items = readAll_(getSheet_());
      return json_({
        ok: true,
        items: items,
        count: items.length,
        serverTime: new Date().toISOString()
      });
    }

    if (action === 'get') {
      var key = String(getParam_(e, 'repoKey') || '').trim();
      var found = null;
      var all = readAll_(getSheet_());
      for (var i = 0; i < all.length; i++) {
        if (all[i].repoKey === key) { found = all[i]; break; }
      }
      return json_({ ok: true, item: found });
    }

    return json_({ ok: false, error: '지원하지 않는 action: ' + action });
  } catch (err) {
    return json_({ ok: false, error: errorText_(err) });
  }
}

/* ------------------------------------------------------------
 *  POST
 * ---------------------------------------------------------- */
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    var body = parseBody_(e);
    var op = String(body.op || 'upsert');

    if (op === 'ping') {
      return json_({ ok: true, app: 'RepoHub', version: VERSION, serverTime: new Date().toISOString() });
    }

    var sheet = getSheet_();

    if (op === 'upsert') {
      var item = normalizeItem_(body.item);
      if (!item) return json_({ ok: false, error: 'item.repoKey 가 필요합니다.' });
      upsertMany_(sheet, [item]);
      return json_({ ok: true, item: item });
    }

    if (op === 'upsertMany') {
      var rawItems = body.items || [];
      if (!isArray_(rawItems)) {
        return json_({ ok: false, error: 'items 는 배열이어야 합니다.' });
      }
      if (rawItems.length > MAX_ITEMS_PER_CALL) {
        return json_({ ok: false, error: '한 번에 ' + MAX_ITEMS_PER_CALL + '개까지만 저장할 수 있습니다.' });
      }
      var normalized = [];
      for (var i = 0; i < rawItems.length; i++) {
        var n = normalizeItem_(rawItems[i]);
        if (n) normalized.push(n);
      }
      var saved = upsertMany_(sheet, normalized);
      return json_({ ok: true, count: saved, serverTime: new Date().toISOString() });
    }

    if (op === 'delete') {
      var repoKey = String(body.repoKey || '').trim();
      if (!repoKey) return json_({ ok: false, error: 'repoKey 가 필요합니다.' });
      var deleted = deleteRow_(sheet, repoKey);
      return json_({ ok: true, deleted: deleted });
    }

    return json_({ ok: false, error: '지원하지 않는 op: ' + op });
  } catch (err) {
    return json_({ ok: false, error: errorText_(err) });
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

/* ------------------------------------------------------------
 *  Sheet helpers
 * ---------------------------------------------------------- */
function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
    // 텍스트 열: repoKey(A) · note(D) · updatedAt(E) — 날짜/수식 자동 변환 방지
    sheet.getRange(1, 1, sheet.getMaxRows(), 1).setNumberFormat('@');
    sheet.getRange(1, 4, sheet.getMaxRows(), 1).setNumberFormat('@');
    sheet.getRange(1, 5, sheet.getMaxRows(), 1).setNumberFormat('@');
    try {
      sheet.setColumnWidth(1, 240);
      sheet.setColumnWidth(2, 90);
      sheet.setColumnWidth(3, 70);
      sheet.setColumnWidth(4, 420);
      sheet.setColumnWidth(5, 170);
    } catch (ignored) {}
  }

  return sheet;
}

function countRows_(sheet) {
  var last = sheet.getLastRow();
  return last > 1 ? last - 1 : 0;
}

function readAll_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];

  var values = sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var items = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var key = String(row[0] || '').trim();
    if (!key) continue;
    items.push({
      repoKey: key,
      status: String(row[1] || '').trim(),
      pinned: toBool_(row[2]),
      note: String(row[3] === null || row[3] === undefined ? '' : row[3]),
      updatedAt: toIso_(row[4])
    });
  }
  return items;
}

function indexRows_(sheet) {
  var map = {};
  var last = sheet.getLastRow();
  if (last < 2) return map;

  var keys = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    var k = String(keys[i][0] || '').trim();
    if (k && !Object.prototype.hasOwnProperty.call(map, k)) {
      map[k] = i + 2;
    }
  }
  return map;
}

function upsertMany_(sheet, items) {
  if (!items || !items.length) return 0;

  var index = indexRows_(sheet);
  var appended = [];

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var row = [
      item.repoKey,
      item.status,
      item.pinned ? 'TRUE' : 'FALSE',
      item.note,
      item.updatedAt
    ];
    var rowNumber = index[item.repoKey];
    if (rowNumber > 0) {
      sheet.getRange(rowNumber, 1, 1, HEADERS.length).setValues([row]);
    } else {
      appended.push(row);
      index[item.repoKey] = false; // 같은 호출 안에서 중복 append 방지
    }
  }

  if (appended.length) {
    var start = sheet.getLastRow() + 1;
    // 값보다 먼저 텍스트 서식 적용 (수식/날짜 자동 변환 방지)
    sheet.getRange(start, 1, appended.length, HEADERS.length).setNumberFormat('@');
    sheet.getRange(start, 1, appended.length, HEADERS.length).setValues(appended);
  }

  return items.length;
}

function deleteRow_(sheet, repoKey) {
  var index = indexRows_(sheet);
  var rowNumber = index[repoKey];
  if (!rowNumber) return 0;
  sheet.deleteRow(rowNumber);
  return 1;
}

/* ------------------------------------------------------------
 *  Normalization / parsing
 * ---------------------------------------------------------- */
function normalizeItem_(raw) {
  if (!raw || typeof raw !== 'object') return null;

  var repoKey = String(raw.repoKey || '').trim();
  if (!repoKey) return null;
  if (repoKey.length > 255) repoKey = repoKey.slice(0, 255);

  var status = String(raw.status || '').trim();
  if (STATUS_IDS.indexOf(status) === -1) status = '';

  var note = raw.note === null || raw.note === undefined ? '' : String(raw.note);
  if (note.length > MAX_NOTE_LENGTH) note = note.slice(0, MAX_NOTE_LENGTH);

  return {
    repoKey: repoKey,
    status: status,
    pinned: toBool_(raw.pinned),
    note: note,
    updatedAt: toIso_(raw.updatedAt)
  };
}

function parseBody_(e) {
  var raw = '';
  if (e && e.postData && e.postData.contents) {
    raw = e.postData.contents;
  } else if (e && e.parameter && e.parameter.payload) {
    raw = e.parameter.payload;
  }
  if (!raw) return {};

  // form-encoded 로 들어온 경우 payload 필드 사용
  if (e && e.postData && e.postData.type === 'application/x-www-form-urlencoded') {
    if (e.parameter && e.parameter.payload) raw = e.parameter.payload;
  }

  try {
    var parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    throw new Error('요청 본문이 JSON이 아닙니다.');
  }
}

function toBool_(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  return /^(true|1|y|yes|on)$/i.test(String(value).trim());
}

function toIso_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString();
  var text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return new Date().toISOString();
  var parsed = new Date(text);
  if (!isNaN(parsed.getTime())) return parsed.toISOString();
  return new Date().toISOString();
}

function getParam_(e, name) {
  return e && e.parameter ? e.parameter[name] : '';
}

function isArray_(value) {
  return Object.prototype.toString.call(value) === '[object Array]';
}

function errorText_(err) {
  if (!err) return '알 수 없는 오류';
  return String(err.message || err);
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
