/* =========================================================
   RepoHub — app.js
   정적 PWA · GitHub GraphQL 멀티 계정 + GitHub Gist(Secret) / Google Sheets DB
   ========================================================= */
(() => {
  "use strict";

  /* ---------------------------------------------------------
     Constants
     --------------------------------------------------------- */
  const GQL_ENDPOINT = "https://api.github.com/graphql";
  const GIST_API_ROOT = "https://api.github.com";
  const GIST_DB_FILE = "repohub-db.json";
  const GIST_DESCRIPTION = "RepoHub Sync DB";
  const GIST_SCOPE_HINT =
    "GitHub 토큰에 gist 권한을 추가하거나 Google 시트 모드를 사용하세요.";
  const PAGE_SIZE = 100;
  const MAX_PAGES = 5; // 계정당 최대 500개 저장소

  const LS = {
    accounts: "repohub.accounts.v1",
    notes: "repohub.notes.v1",
    sheet: "repohub.sheet.v1",
    prefs: "repohub.prefs.v1",
    cache: "repohub.cache.v1",
  };

  const STATUSES = [
    { id: "todo", label: "할 일", color: "#94a3b8" },
    { id: "doing", label: "진행 중", color: "#3b82f6" },
    { id: "review", label: "리뷰 필요", color: "#f59e0b" },
    { id: "done", label: "완료", color: "#22c55e" },
    { id: "hold", label: "보류", color: "#ef4444" },
  ];
  const STATUS_MAP = Object.fromEntries(STATUSES.map((s) => [s.id, s]));

  const ACCOUNT_COLORS = [
    "#6366f1", "#0ea5e9", "#f59e0b", "#10b981",
    "#ec4899", "#8b5cf6", "#f97316", "#14b8a6",
  ];

  const REPO_QUERY = `
query($first: Int!, $cursor: String) {
  viewer {
    login
    name
    avatarUrl
    repositories(
      first: $first
      after: $cursor
      ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      orderBy: {field: PUSHED_AT, direction: DESC}
    ) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        nameWithOwner
        url
        description
        isPrivate
        isFork
        isArchived
        stargazerCount
        pushedAt
        primaryLanguage { name color }
        issues(states: OPEN) { totalCount }
        pullRequests(states: OPEN) { totalCount }
        defaultBranchRef {
          name
          target {
            ... on Commit {
              oid
              committedDate
              messageHeadline
              statusCheckRollup { state }
            }
          }
        }
      }
    }
  }
  rateLimit { limit cost remaining resetAt }
}`;

  const VIEWER_QUERY = `query { viewer { login name avatarUrl } }`;

  /* ---------------------------------------------------------
     State
     --------------------------------------------------------- */
  const state = {
    accounts: [],
    notes: {},
    prefs: { theme: "auto", sort: "pushed", hideForks: false, gistAuto: true },
    sheet: {
      mode: "",
      url: "",
      gistId: "",
      gistAccountId: "",
      gistUrl: "",
      connectedAt: null,
      lastSyncAt: null,
      itemCount: 0,
      error: "",
      warning: "",
    },
    repos: [],
    fetchedAt: null,
    filter: "all",
    search: "",
    loading: false,
    detailKey: null,
    accountErrors: [],
    syncing: false,
    pendingRefresh: false,
    editingAccountId: "",
    sheetBusy: false,
    gistSyncing: false,
    syncView: "",
  };

  /* ---------------------------------------------------------
     Small helpers
     --------------------------------------------------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const escapeHtml = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));

  const uid = () =>
    "a" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);

  const readJSON = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };

  const writeJSON = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      console.warn("저장 실패", key, err);
      return false;
    }
  };

  const validGitHubUrl = (url) =>
    typeof url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(url)
      ? url.replace(/\/$/, "")
      : "#";

  const timeAgo = (iso) => {
    if (!iso) return "—";
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return "—";
    const diff = Date.now() - t;
    if (diff < 45 * 1000) return "방금 전";
    const m = Math.round(diff / 60000);
    if (m < 60) return `${m}분 전`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}시간 전`;
    const d = Math.round(h / 24);
    if (d < 7) return `${d}일 전`;
    return new Date(t).toLocaleDateString("ko-KR", {
      year: "numeric", month: "2-digit", day: "2-digit",
    });
  };

  const dateTime = (iso) => {
    if (!iso) return "—";
    const t = new Date(iso);
    if (!Number.isFinite(t.getTime())) return "—";
    return t.toLocaleString("ko-KR", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  };

  let toastTimer = null;
  function toast(message, kind = "", ms = 2600) {
    const node = $("#toast");
    node.textContent = message;
    node.dataset.kind = kind;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, ms);
  }

  /* ---------------------------------------------------------
     Persistence
     --------------------------------------------------------- */
  function normalizeSyncState(raw) {
    const saved = raw && typeof raw === "object" ? raw : {};
    const url = typeof saved.url === "string" ? saved.url : "";
    const mode = ["gist", "sheets"].includes(saved.mode)
      ? saved.mode
      : url
        ? "sheets"
        : "";
    return {
      mode,
      url,
      gistId: typeof saved.gistId === "string" ? saved.gistId : "",
      gistAccountId: typeof saved.gistAccountId === "string" ? saved.gistAccountId : "",
      gistUrl: typeof saved.gistUrl === "string" ? saved.gistUrl : "",
      connectedAt: saved.connectedAt || null,
      lastSyncAt: saved.lastSyncAt || null,
      itemCount: Number.isFinite(saved.itemCount) ? saved.itemCount : 0,
      error: "",
      warning: "",
    };
  }

  function loadState() {
    const accounts = readJSON(LS.accounts, []);
    state.accounts = Array.isArray(accounts) ? accounts : [];
    const notes = readJSON(LS.notes, {});
    state.notes = notes && typeof notes === "object" ? notes : {};
    state.sheet = normalizeSyncState(readJSON(LS.sheet, null));
    const prefs = readJSON(LS.prefs, null);
    if (prefs && typeof prefs === "object") {
      state.prefs = { ...state.prefs, ...prefs };
    }
    if (!["auto", "light", "dark"].includes(state.prefs.theme)) state.prefs.theme = "auto";
    if (typeof state.prefs.gistAuto !== "boolean") state.prefs.gistAuto = true;
    const cache = readJSON(LS.cache, null);
    if (cache && Array.isArray(cache.repos)) {
      state.repos = cache.repos;
      state.fetchedAt = cache.fetchedAt || null;
    }
  }

  const persistAccounts = () => writeJSON(LS.accounts, state.accounts);
  const persistNotes = () => writeJSON(LS.notes, state.notes);
  const persistSheet = () => writeJSON(LS.sheet, state.sheet);
  const persistPrefs = () => writeJSON(LS.prefs, state.prefs);
  const persistCache = () =>
    writeJSON(LS.cache, { repos: state.repos, fetchedAt: state.fetchedAt });

  /* ---------------------------------------------------------
     GitHub API
     --------------------------------------------------------- */
  async function gql(token, query, variables = {}) {
    let res;
    try {
      res = await fetch(GQL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch {
      throw new Error("네트워크에 연결하지 못했습니다.");
    }

    let json = null;
    try { json = await res.json(); } catch { /* noop */ }

    if (!res.ok) {
      const detail = json && json.message ? ` — ${json.message}` : "";
      if (res.status === 401) throw new Error("토큰이 유효하지 않습니다 (401).");
      if (res.status === 403) throw new Error(`권한 또는 호출 한도 오류 (403)${detail}`);
      if (res.status === 404) throw new Error("GitHub API를 찾을 수 없습니다 (404).");
      throw new Error(`GitHub 오류 ${res.status}${detail}`);
    }
    if (!json) throw new Error("GitHub 응답을 해석하지 못했습니다.");
    if (Array.isArray(json.errors) && json.errors.length) {
      if (!json.data) throw new Error(json.errors[0].message || "GitHub GraphQL 오류");
      console.warn("GraphQL 부분 오류:", json.errors);
    }
    return json.data;
  }

  async function fetchViewer(token) {
    const data = await gql(token, VIEWER_QUERY);
    if (!data || !data.viewer) throw new Error("계정 정보를 확인하지 못했습니다.");
    return data.viewer;
  }

  function normalizeRepo(node, account, login) {
    const target = node.defaultBranchRef && node.defaultBranchRef.target
      ? node.defaultBranchRef.target
      : null;
    return {
      key: `${login}/${node.name}`.toLowerCase(),
      accountId: account.id,
      accountAlias: account.alias,
      accountColor: account.color,
      login,
      name: node.name,
      nameWithOwner: node.nameWithOwner,
      url: node.url,
      description: node.description || "",
      isPrivate: Boolean(node.isPrivate),
      isFork: Boolean(node.isFork),
      isArchived: Boolean(node.isArchived),
      stars: Number(node.stargazerCount) || 0,
      pushedAt: node.pushedAt || null,
      language: node.primaryLanguage
        ? { name: node.primaryLanguage.name, color: node.primaryLanguage.color || "#8b93a7" }
        : null,
      issues: node.issues ? Number(node.issues.totalCount) || 0 : 0,
      prs: node.pullRequests ? Number(node.pullRequests.totalCount) || 0 : 0,
      branch: node.defaultBranchRef ? node.defaultBranchRef.name : null,
      commit: target
        ? {
            oid: target.oid,
            date: target.committedDate || null,
            message: target.messageHeadline || "",
            ci: target.statusCheckRollup ? target.statusCheckRollup.state : null,
          }
        : null,
    };
  }

  async function fetchAccountRepos(account) {
    const collected = [];
    let cursor = null;
    let viewer = null;
    let total = 0;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await gql(account.token, REPO_QUERY, { first: PAGE_SIZE, cursor });
      if (!data || !data.viewer) throw new Error("응답에 계정 정보가 없습니다.");
      viewer = data.viewer;
      const conn = viewer.repositories;
      total = conn.totalCount || 0;
      for (const node of conn.nodes) {
        collected.push(normalizeRepo(node, account, viewer.login));
      }
      if (!conn.pageInfo || !conn.pageInfo.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
    }

    // 계정 신원 갱신
    const changed =
      account.login !== viewer.login ||
      (account.name || "") !== (viewer.name || "") ||
      (account.avatarUrl || "") !== (viewer.avatarUrl || "") ||
      account.lastError;
    if (changed) {
      account.login = viewer.login;
      account.name = viewer.name || "";
      account.avatarUrl = viewer.avatarUrl || "";
      account.lastError = "";
      persistAccounts();
    }
    account._totalCount = total;
    return collected;
  }

  async function refreshAll({ manual = false } = {}) {
    if (!state.accounts.length) return;
    if (state.syncing) {
      state.pendingRefresh = true;
      return;
    }
    state.syncing = true;
    state.accountErrors = [];
    state.loading = state.repos.length === 0;
    renderSyncStatus();
    renderLoading();

    const results = await Promise.all(
      state.accounts.map(async (account) => {
        try {
          const repos = await fetchAccountRepos(account);
          return { account, repos, error: null };
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          account.lastError = message;
          return { account, repos: [], error: message };
        }
      })
    );

    const byKey = new Map();
    for (const result of results) {
      if (result.error) {
        state.accountErrors.push({
          alias: result.account.alias,
          login: result.account.login || "?",
          message: result.error,
        });
        continue;
      }
      for (const repo of result.repos) {
        const prev = byKey.get(repo.key);
        if (!prev) {
          byKey.set(repo.key, repo);
        } else {
          const prevTime = prev.pushedAt ? Date.parse(prev.pushedAt) : 0;
          const nextTime = repo.pushedAt ? Date.parse(repo.pushedAt) : 0;
          if (nextTime > prevTime) byKey.set(repo.key, repo);
        }
      }
    }

    state.repos = Array.from(byKey.values());
    state.fetchedAt = new Date().toISOString();
    persistAccounts();
    persistCache();
    state.syncing = false;
    state.loading = false;

    render();
    if (state.pendingRefresh) {
      state.pendingRefresh = false;
      refreshAll();
      return;
    }
    if (manual) {
      const failed = state.accountErrors.length;
      toast(
        failed
          ? `${state.repos.length}개 저장소 · ${failed}개 계정 오류`
          : `${state.repos.length}개 저장소를 새로고침했습니다`,
        failed ? "err" : "ok"
      );
    }
  }

  /* ---------------------------------------------------------
     Notes (핀 · 상태 · 메모)
     --------------------------------------------------------- */
  function getNote(key) {
    const found = state.notes[key];
    if (found) {
      return {
        key,
        status: STATUS_MAP[found.status] ? found.status : "",
        pinned: Boolean(found.pinned),
        note: typeof found.note === "string" ? found.note : "",
        updatedAt: found.updatedAt || null,
        dirty: Boolean(found.dirty),
      };
    }
    return { key, status: "", pinned: false, note: "", updatedAt: null, dirty: false };
  }

  function hasNoteData(note) {
    return Boolean(note && (note.status || note.pinned || note.note));
  }

  function setNote(key, patch, { quiet = false } = {}) {
    const prev = getNote(key);
    const next = {
      ...prev,
      ...patch,
      key,
      updatedAt: new Date().toISOString(),
      dirty: true,
    };
    state.notes[key] = next;
    persistNotes();
    // 상세를 편집하는 동안에는 뒤 목록을 매번 다시 그리지 않는다(성능). 닫을 때 반영된다.
    if (state.detailKey === key) updateDetailSaveState();
    else renderList();
    schedulePush();
    if (!quiet) renderSyncStatus();
    return next;
  }

  function clearNoteText(key) {
    setNote(key, { note: "" });
    const input = $("#note-input");
    if (input && state.detailKey === key) input.value = "";
    toast("메모를 비웠습니다");
  }

  /* ---------------------------------------------------------
     Google Sheets DB (Apps Script)
     --------------------------------------------------------- */
  const normalizeSheetUrl = (raw) => String(raw || "").trim().replace(/\/+$/, "");

  function validateSheetUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return "URL 형식이 아닙니다. https://script.google.com/macros/s/…/exec 를 붙여넣으세요.";
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "http(s) URL만 사용할 수 있습니다.";
    }
    const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol === "http:" && !isLocal) {
      return "https URL을 사용하세요. (http는 로컬 테스트에서만 허용)";
    }
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec$/.test(url) && !isLocal) {
      return "Apps Script 웹 앱 URL(…/exec)이 아닙니다. 배포 화면의 웹 앱 URL을 복사하세요.";
    }
    return "";
  }

  async function fetchWithTimeout(url, options = {}, ms = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, { ...options, signal: controller.signal, redirect: "follow" });
    } finally {
      clearTimeout(timer);
    }
  }

  async function sheetGet(base, action, ms = 15000) {
    const url = `${base}?action=${encodeURIComponent(action)}&_=${Date.now()}`;
    const res = await fetchWithTimeout(url, { method: "GET", headers: { Accept: "application/json" } }, ms);
    if (!res.ok) throw new Error(`시트 응답 오류 ${res.status}`);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("시트가 JSON이 아닌 응답을 보냈습니다. 배포 URL과 액세스 권한을 확인하세요.");
    }
    if (!json || json.ok === false) {
      throw new Error((json && json.error) || "시트가 요청을 거부했습니다.");
    }
    return json;
  }

  async function sheetPing(base) {
    const json = await sheetGet(base, "ping", 20000);
    if (!json.ok) throw new Error("연결 테스트에 실패했습니다.");
    return json;
  }

  async function sheetList(base) {
    const json = await sheetGet(base, "list", 20000);
    return Array.isArray(json.items) ? json.items : [];
  }

  async function sheetPost(base, payload) {
    // Apps Script는 CORS 프리플라이트를 처리하지 않으므로 단순 요청(text/plain)으로 보낸다.
    const res = await fetchWithTimeout(base, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    }, 20000);
    if (!res.ok) throw new Error(`시트 저장 오류 ${res.status}`);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("시트 저장 응답을 해석하지 못했습니다.");
    }
    if (!json || json.ok === false) {
      throw new Error((json && json.error) || "시트 저장에 실패했습니다.");
    }
    return json;
  }

  function normalizeRemoteNote(item) {
    const status = STATUS_MAP[item.status] ? item.status : "";
    const pinned =
      item.pinned === true || /^(true|1|y|yes|on)$/i.test(String(item.pinned || ""));
    const updatedAt =
      typeof item.updatedAt === "string" && !Number.isNaN(Date.parse(item.updatedAt))
        ? new Date(item.updatedAt).toISOString()
        : new Date().toISOString();
    return {
      key: String(item.repoKey || "").trim().toLowerCase(),
      status,
      pinned,
      note: typeof item.note === "string" ? item.note : String(item.note || ""),
      updatedAt,
      dirty: false,
    };
  }

  function mergeRemoteNotes(items) {
    let merged = 0;
    for (const raw of items) {
      if (!raw || !raw.repoKey) continue;
      const remote = normalizeRemoteNote(raw);
      if (!remote.key) continue;
      const local = state.notes[remote.key];
      const localTime = local ? Date.parse(local.updatedAt || "") || 0 : -1;
      const remoteTime = Date.parse(remote.updatedAt) || 0;
      if (!local || remoteTime > localTime) {
        state.notes[remote.key] = remote;
        merged += 1;
      }
    }
    if (merged) persistNotes();
    return merged;
  }

  let pushTimer = null;
  function schedulePush(delay = 700) {
    if (!activeMode()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushDirty({ quiet: true }); }, delay);
  }

  let pushing = false;
  let gistBusy = false;
  async function pushDirty({ quiet = false } = {}) {
    if (activeMode() === "gist") {
      await gistSync({ quiet });
      return true;
    }
    if (activeMode() !== "sheets" || pushing) return false;
    const pending = Object.values(state.notes).filter((n) => n && n.dirty);
    if (!pending.length) return true;

    pushing = true;
    renderSyncStatus();
    const items = pending.map((n) => ({
      repoKey: n.key,
      status: n.status || "",
      pinned: Boolean(n.pinned),
      note: n.note || "",
      updatedAt: n.updatedAt || new Date().toISOString(),
    }));
    try {
      await sheetPost(state.sheet.url, { op: "upsertMany", items });
      for (const item of items) {
        if (state.notes[item.repoKey]) {
          state.notes[item.repoKey].dirty = false;
          state.notes[item.repoKey].updatedAt = item.updatedAt;
        }
      }
      state.sheet.lastSyncAt = new Date().toISOString();
      persistNotes();
      persistSheet();
      if (!quiet) toast("Google 시트에 저장했습니다", "ok", 1600);
      return true;
    } catch (err) {
      console.warn("시트 저장 실패", err);
      setSyncStatusText(
        `시트 저장 실패 — 로컬에 보관 중 (${err.message || "오류"})`,
        "error"
      );
      toast("시트 저장 실패 — 이 브라우저에 보관했습니다", "err", 3200);
      return false;
    } finally {
      pushing = false;
      renderSyncStatus();
      updateDetailSaveState();
      renderSheetPanel();
    }
  }

  async function pullFromSheet({ quiet = false } = {}) {
    if (!state.sheet.url) return 0;
    try {
      const items = await sheetList(state.sheet.url);
      const merged = mergeRemoteNotes(items);
      state.sheet.lastSyncAt = new Date().toISOString();
      state.sheet.itemCount = items.length;
      persistSheet();
      render();
      if (!quiet && merged) toast(`시트에서 ${merged}개 항목을 불러왔습니다`, "ok", 1800);
      return merged;
    } catch (err) {
      setSyncStatusText(`시트 불러오기 실패 — ${err.message || "오류"}`, "error");
      if (!quiet) toast("시트에서 불러오지 못했습니다", "err");
      return 0;
    }
  }

  async function pushAllNotes({ quiet = false } = {}) {
    if (!state.sheet.url || pushing) return false;
    const items = localDbNotes();
    if (!items.length) return true;
    pushing = true;
    renderSyncStatus();
    try {
      const snapshot = dirtySnapshot();
      await sheetPost(state.sheet.url, { op: "upsertMany", items });
      clearDirtyFlags(snapshot);
      state.sheet.lastSyncAt = new Date().toISOString();
      state.sheet.itemCount = items.length;
      persistSheet();
      if (!quiet) toast("Google 시트에 저장했습니다", "ok", 1600);
      return true;
    } catch (err) {
      console.warn("시트 전체 저장 실패", err);
      setSyncStatusText(`시트 저장 실패 — 로컬에 보관 중 (${err.message || "오류"})`, "error");
      return false;
    } finally {
      pushing = false;
      renderSyncStatus();
      renderSheetPanel();
    }
  }

  /* ---------------------------------------------------------
     GitHub Gist DB (Secret Gist · 자동 탐색/생성/병합)
     --------------------------------------------------------- */
  function activeMode() {
    if (state.sheet.mode === "sheets" && state.sheet.url) return "sheets";
    if (state.sheet.mode === "gist" && state.sheet.gistId) return "gist";
    return "";
  }

  function pickGistAccount(preferredId) {
    const wanted = preferredId || state.sheet.gistAccountId;
    if (wanted) {
      const hit = state.accounts.find((a) => a.id === wanted && a.token);
      if (hit) return hit;
    }
    return state.accounts.find((a) => a.token) || null;
  }

  function localDbNotes() {
    return Object.values(state.notes)
      .filter((n) => n && n.key)
      .map((n) => ({
        repoKey: n.key,
        status: n.status || "",
        pinned: Boolean(n.pinned),
        note: n.note || "",
        updatedAt: n.updatedAt || new Date().toISOString(),
      }))
      .sort((a, b) => (a.repoKey < b.repoKey ? -1 : a.repoKey > b.repoKey ? 1 : 0));
  }

  function buildDbContent() {
    return JSON.stringify(
      {
        app: "RepoHub",
        version: 1,
        updatedAt: new Date().toISOString(),
        notes: localDbNotes(),
      },
      null,
      2
    );
  }

  function notesSignature(notes) {
    const rows = notes
      .map((n) => [
        String(n.repoKey || "").toLowerCase(),
        n.status || "",
        Boolean(n.pinned),
        n.note || "",
        n.updatedAt || "",
      ])
      .filter((row) => row[0])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify(rows);
  }

  function clearDirtyFlags(snapshot = null) {
    let touched = false;
    for (const [key, note] of Object.entries(state.notes)) {
      if (!note || !note.dirty) continue;
      // 전송 중에 새로 고친 메모는 dirty로 남긴다.
      if (snapshot && snapshot[key] !== note.updatedAt) continue;
      note.dirty = false;
      touched = true;
    }
    if (touched) persistNotes();
  }

  function dirtySnapshot() {
    const map = {};
    for (const [key, note] of Object.entries(state.notes)) {
      if (note) map[key] = note.updatedAt;
    }
    return map;
  }

  function gistErrorMessage(err) {
    return (err && err.message) || "GitHub Gist 동기화에 실패했습니다.";
  }

  async function ghGistFetch(token, path, { method = "GET", body = null, ms = 20000 } = {}) {
    let res;
    try {
      res = await fetchWithTimeout(
        `${GIST_API_ROOT}${path}`,
        {
          method,
          headers: {
            Authorization: `bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        ms
      );
    } catch {
      throw new Error("GitHub Gist API에 연결하지 못했습니다. 네트워크를 확인하세요.");
    }

    if (!res.ok) {
      let detail = "";
      try {
        const json = await res.json();
        if (json && json.message) detail = json.message;
      } catch { /* noop */ }
      if (res.status === 401) {
        throw new Error("토큰이 유효하지 않습니다 (401). 설정에서 토큰을 다시 확인하세요.");
      }
      if (res.status === 403) {
        throw new Error(`토큰에 gist 권한이 없습니다(403). ${GIST_SCOPE_HINT}`);
      }
      if (res.status === 404) {
        throw new Error(
          `Gist를 찾을 수 없습니다(404). 토큰에 gist 권한이 없거나 Gist가 삭제되었습니다. ${GIST_SCOPE_HINT}`
        );
      }
      throw new Error(`Gist API 오류 ${res.status}${detail ? ` — ${detail}` : ""}`);
    }
    if (res.status === 204) return null;
    try {
      return await res.json();
    } catch {
      throw new Error("Gist 응답을 해석하지 못했습니다.");
    }
  }

  async function gistListAll(token) {
    const all = [];
    for (let page = 1; page <= 3; page += 1) {
      const batch = await ghGistFetch(token, `/gists?per_page=100&page=${page}`);
      if (!Array.isArray(batch) || !batch.length) break;
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  function findRepoHubGist(gists) {
    // 공개 Gist에 메모를 올리면 노출되므로 비공개(Secret) Gist만 쓴다.
    const withDb = gists.filter(
      (gist) => gist && gist.files && gist.files[GIST_DB_FILE] && gist.public !== true
    );
    if (!withDb.length) return null;
    const named = withDb.filter(
      (gist) => String(gist.description || "").trim() === GIST_DESCRIPTION
    );
    return named[0] || withDb[0];
  }

  function hasPublicRepoHubGist(gists) {
    return gists.some(
      (gist) => gist && gist.public === true && gist.files && gist.files[GIST_DB_FILE]
    );
  }

  async function gistReadDb(token, gist) {
    const file = gist && gist.files ? gist.files[GIST_DB_FILE] : null;
    if (!file) return { notes: [], updatedAt: null };
    let text = typeof file.content === "string" ? file.content : "";
    if (!text && file.truncated && file.raw_url) {
      const res = await fetchWithTimeout(file.raw_url, {
        headers: { Authorization: `bearer ${token}`, Accept: "application/vnd.github.raw+json" },
      });
      if (res.ok) text = await res.text();
    }
    if (!text) return { notes: [], updatedAt: null };
    let db;
    try {
      db = JSON.parse(text);
    } catch {
      throw new Error(`Gist의 ${GIST_DB_FILE} 파일 형식이 올바르지 않습니다.`);
    }
    const notes = Array.isArray(db && db.notes) ? db.notes : Array.isArray(db) ? db : [];
    return { notes, updatedAt: db && db.updatedAt ? db.updatedAt : null };
  }

  function setGistStateBox(html, className) {
    const box = $("#gist-state");
    if (!box) return;
    box.className = className;
    box.innerHTML = html;
  }

  function handleGistError(err) {
    const message = gistErrorMessage(err);
    state.sheet.error = message;
    persistSheet();
    setSyncStatusText(`Gist 동기화 보류 — ${message}`, "error");
    setFormStatus("#gist-form-status", message, "err");
    if (activeMode() === "gist") setGistStateBox(activeGistStateHtml(), "sheet-state is-on");
    else
      setGistStateBox(
        `<span class="ss-head"><span aria-hidden="true">⚠️</span> Gist 자동 동기화를 시작하지 못했습니다</span>
         <span class="ss-url">${escapeHtml(message)}</span>`,
        "sheet-state is-err"
      );
  }

  async function gistSync({ quiet = false, force = false } = {}) {
    const conn = state.sheet;
    if (conn.mode !== "gist" || !conn.gistId) return { merged: 0, pushed: false };
    if (gistBusy) return { merged: 0, pushed: false, busy: true };
    const account = pickGistAccount(conn.gistAccountId);
    if (!account) {
      handleGistError(new Error("동기화에 사용할 GitHub 계정이 없습니다. 설정 → GitHub 계정에서 추가하세요."));
      return { merged: 0, pushed: false };
    }

    gistBusy = true;
    state.gistSyncing = true;
    renderSyncStatus();
    try {
      const gist = await ghGistFetch(account.token, `/gists/${encodeURIComponent(conn.gistId)}`);
      const remote = await gistReadDb(account.token, gist);
      const remoteNorm = remote.notes.map(normalizeRemoteNote).filter((n) => n.key);
      const merged = mergeRemoteNotes(remote.notes);
      const localNotes = localDbNotes();
      const changed = force || notesSignature(remoteNorm) !== notesSignature(localNotes);
      let pushed = false;
      if (changed) {
        const snapshot = dirtySnapshot();
        const content = buildDbContent();
        const updated = await ghGistFetch(account.token, `/gists/${encodeURIComponent(conn.gistId)}`, {
          method: "PATCH",
          body: { files: { [GIST_DB_FILE]: { content } } },
        });
        if (updated && updated.html_url) conn.gistUrl = updated.html_url;
        clearDirtyFlags(snapshot);
        pushed = true;
      }
      conn.lastSyncAt = new Date().toISOString();
      conn.itemCount = localNotes.length;
      conn.gistAccountId = account.id;
      conn.error = "";
      persistSheet();
      renderList();
      renderSyncStatus();
      renderGistPanel();
      updateDetailSaveState();
      if (!quiet) {
        toast(
          pushed
            ? merged
              ? `Gist 동기화 — ${merged}개 병합 · 저장 완료`
              : "GitHub Gist에 저장했습니다"
            : "Gist가 최신 상태입니다",
          "ok",
          1800
        );
        setFormStatus(
          "#gist-form-status",
          pushed ? "Gist에 저장했습니다." : "Gist와 같은 상태입니다.",
          "ok"
        );
      }
      return { merged, pushed };
    } catch (err) {
      handleGistError(err);
      if (!quiet) toast(`Gist 동기화 실패 — ${gistErrorMessage(err)}`, "err", 3600);
      return { merged: 0, pushed: false, error: err };
    } finally {
      gistBusy = false;
      state.gistSyncing = false;
      renderSyncStatus();
      renderGistPanel();
      updateDetailSaveState();
    }
  }

  async function gistConnect({ auto = false, accountId = "" } = {}) {
    const account = pickGistAccount(accountId || state.sheet.gistAccountId);
    if (!account) {
      setFormStatus("#gist-form-status", "GitHub 계정을 먼저 추가하세요.", "err");
      return false;
    }
    if (gistBusy) return false;

    const btn = $("#gist-connect");
    if (btn) btn.disabled = true;
    gistBusy = true;
    state.gistSyncing = true;
    if (!auto) setFormStatus("#gist-form-status", "GitHub Gist를 찾는 중…", "busy");
    renderSyncStatus();

    try {
      const gists = await gistListAll(account.token);
      const found = findRepoHubGist(gists);
      const skippedPublic = hasPublicRepoHubGist(gists);
      const conn = state.sheet;

      if (!found) {
        const snapshot = dirtySnapshot();
        const content = buildDbContent();
        const created = await ghGistFetch(account.token, "/gists", {
          method: "POST",
          body: {
            description: GIST_DESCRIPTION,
            public: false,
            files: { [GIST_DB_FILE]: { content } },
          },
        });
        conn.mode = "gist";
        conn.gistId = created && created.id ? created.id : "";
        conn.gistUrl = created && created.html_url ? created.html_url : "";
        conn.gistAccountId = account.id;
        conn.connectedAt = conn.connectedAt || new Date().toISOString();
        conn.lastSyncAt = new Date().toISOString();
        conn.itemCount = Object.keys(state.notes).length;
        conn.error = "";
        conn.warning = skippedPublic
          ? "공개 Gist에 있던 RepoHub DB는 건너뛰고 비공개 Gist를 새로 만들었습니다."
          : "";
        persistSheet();
        clearDirtyFlags(snapshot);
        render();
        setFormStatus(
          "#gist-form-status",
          `새 비공개 Gist를 만들었습니다 — ${GIST_DB_FILE} · 메모 ${conn.itemCount}개`,
          "ok"
        );
        toast(auto ? "GitHub Gist 자동 동기화를 시작했습니다" : "GitHub Gist에 연결했습니다", "ok");
        return true;
      }

      const remote = await gistReadDb(account.token, found);
      const remoteNorm = remote.notes.map(normalizeRemoteNote).filter((n) => n.key);
      const merged = mergeRemoteNotes(remote.notes);
      const localNotes = localDbNotes();
      let pushed = false;
      if (notesSignature(remoteNorm) !== notesSignature(localNotes)) {
        const snapshot = dirtySnapshot();
        const content = buildDbContent();
        const updated = await ghGistFetch(account.token, `/gists/${encodeURIComponent(found.id)}`, {
          method: "PATCH",
          body: { files: { [GIST_DB_FILE]: { content } } },
        });
        if (updated && updated.html_url) conn.gistUrl = updated.html_url;
        clearDirtyFlags(snapshot);
        pushed = true;
      }
      conn.mode = "gist";
      conn.gistId = found.id;
      conn.gistUrl = (found && found.html_url) || conn.gistUrl;
      conn.gistAccountId = account.id;
      conn.connectedAt = conn.connectedAt || new Date().toISOString();
      conn.lastSyncAt = new Date().toISOString();
      conn.itemCount = localNotes.length;
      conn.error = "";
      conn.warning = "";
      persistSheet();
      render();
      setFormStatus(
        "#gist-form-status",
        `기존 비공개 Gist에 연결했습니다 — Gist에서 ${merged}개 병합${pushed ? " · 로컬 항목 저장" : ""}`,
        "ok"
      );
      toast(auto ? "GitHub Gist 자동 동기화를 시작했습니다" : "기존 Gist를 찾아 연결했습니다", "ok");
      return true;
    } catch (err) {
      handleGistError(err);
      return false;
    } finally {
      gistBusy = false;
      state.gistSyncing = false;
      renderSyncStatus();
      renderGistPanel();
      updateDetailSaveState();
      if (btn) btn.disabled = false;
    }
  }

  async function maybeAutoGist() {
    if (state.prefs.gistAuto === false) return false;
    if (state.sheet.mode === "sheets" && state.sheet.url) return false;
    if (state.sheet.mode === "gist" && state.sheet.gistId) return false;
    if (!state.accounts.some((a) => a.token)) return false;
    if (gistBusy) return false;
    return gistConnect({ auto: true });
  }

  /* ---------------------------------------------------------
     Filtering / sorting
     --------------------------------------------------------- */
  function visibleRepos() {
    const search = state.search.trim().toLowerCase();
    let list = state.repos.slice();

    if (state.prefs.hideForks) list = list.filter((r) => !r.isFork);
    if (state.filter !== "all") list = list.filter((r) => r.accountId === state.filter);

    if (search) {
      list = list.filter((r) => {
        const note = getNote(r.key);
        const hay = [
          r.name, r.nameWithOwner, r.description, r.accountAlias, r.login,
          r.language ? r.language.name : "", note.note, note.status,
          STATUS_MAP[note.status] ? STATUS_MAP[note.status].label : "",
        ].join(" ").toLowerCase();
        return hay.includes(search);
      });
    }

    const ciRank = (ci) => {
      if (ci === "FAILURE" || ci === "ERROR") return 0;
      if (ci === "PENDING" || ci === "EXPECTED") return 1;
      if (ci === "SUCCESS") return 2;
      return 3;
    };
    const byPushed = (a, b) => (Date.parse(b.pushedAt || 0) || 0) - (Date.parse(a.pushedAt || 0) || 0);

    switch (state.prefs.sort) {
      case "name":
        list.sort(
          (a, b) =>
            a.name.localeCompare(b.name, "ko", { numeric: true, sensitivity: "base" }) ||
            a.nameWithOwner.localeCompare(b.nameWithOwner)
        );
        break;
      case "stars":
        list.sort((a, b) => b.stars - a.stars || byPushed(a, b));
        break;
      case "issues":
        list.sort((a, b) => b.issues + b.prs - (a.issues + a.prs) || byPushed(a, b));
        break;
      case "ci":
        list.sort((a, b) => {
          const ra = ciRank(a.commit ? a.commit.ci : null);
          const rb = ciRank(b.commit ? b.commit.ci : null);
          return ra - rb || byPushed(a, b);
        });
        break;
      default:
        list.sort(byPushed);
    }
    return list;
  }

  /* ---------------------------------------------------------
     Rendering — cards
     --------------------------------------------------------- */
  function ciBadge(ci) {
    if (ci === "SUCCESS") return '<span class="badge badge-ok">✓ CI 통과</span>';
    if (ci === "FAILURE" || ci === "ERROR") return '<span class="badge badge-bad">✕ CI 실패</span>';
    if (ci === "PENDING" || ci === "EXPECTED") return '<span class="badge badge-warn">● CI 진행</span>';
    return "";
  }

  function statusPill(statusId) {
    const s = STATUS_MAP[statusId];
    if (!s) return "";
    return `<span class="status-pill" style="color:${s.color};background:${s.color}1f;border-color:${s.color}40">
      <span class="pt" style="background:${s.color}"></span>${escapeHtml(s.label)}</span>`;
  }

  function repoCard(repo, { pinned = false } = {}) {
    const note = getNote(repo.key);
    const commit = repo.commit;
    const shortOid = commit && commit.oid ? commit.oid.slice(0, 7) : "";
    const desc = repo.description
      ? `<p class="card-desc" title="${escapeHtml(repo.description)}">${escapeHtml(repo.description)}</p>`
      : '<p class="card-desc is-empty">설명 없음</p>';

    const commitBlock = commit
      ? `<div class="commit" title="">
          <span class="commit-hash">${escapeHtml(shortOid)}</span>
          <span class="commit-msg">${escapeHtml(commit.message || "(커밋 메시지 없음)")}</span>
        </div>`
      : `<div class="commit"><span class="commit-msg">커밋 정보 없음</span></div>`;

    const lang = repo.language
      ? `<span class="meta-item"><span class="lang-dot" style="background:${escapeHtml(repo.language.color)}"></span>${escapeHtml(repo.language.name)}</span>`
      : "";

    const flags = [
      repo.isFork ? '<span class="fork-tag">fork</span>' : "",
      repo.isArchived ? '<span class="archived-tag">보관됨</span>' : "",
    ].join("");

    return `
      <article class="card ${pinned ? "is-pinned" : ""}" data-key="${escapeHtml(repo.key)}" tabindex="0" role="button"
        aria-label="${escapeHtml(repo.nameWithOwner)} 상세 보기">
        <div class="card-top">
          <span class="owner-badge" style="background:${repo.accountColor || "#6366f1"}1f;color:${repo.accountColor || "#6366f1"}">
            <span class="chip-dot" style="background:${repo.accountColor || "#6366f1"}"></span>${escapeHtml(repo.accountAlias)}
          </span>
          <span class="vis-badge">${repo.isPrivate ? "🔒 비공개" : "공개"}</span>
          ${flags}
          <span class="card-top-spacer"></span>
          <button class="card-pin ${note.pinned ? "is-on" : ""}" type="button"
            data-pin="${escapeHtml(repo.key)}" aria-pressed="${note.pinned}"
            aria-label="${note.pinned ? "핀 고정 해제" : "핀 고정"}" title="${note.pinned ? "핀 고정 해제" : "핀 고정"}">
            <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
              <path d="M14 3 21 10l-2 2-1.5-1.5-3.4 3.4.4 4.1-1.4 1.4-4.1-4.1L5 19l-1-1 3.7-3.7-4.1-4.1L5 8.8l4.1.4 3.4-3.4L11 4l3-1Z"
                fill="${note.pinned ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            </svg>
          </button>
        </div>
        <div class="card-title"><h3>${escapeHtml(repo.name)}</h3></div>
        ${desc}
        ${commitBlock}
        <div class="card-meta">
          ${lang}
          ${repo.stars ? `<span class="meta-item">★ ${repo.stars}</span>` : ""}
          <span class="meta-item" title="${commit && commit.date ? escapeHtml(dateTime(commit.date)) : ""}">${timeAgo(repo.pushedAt)} 푸시</span>
          ${repo.issues ? `<span class="meta-item">이슈 ${repo.issues}</span>` : ""}
          ${repo.prs ? `<span class="meta-item">PR ${repo.prs}</span>` : ""}
        </div>
        <div class="card-foot">
          ${ciBadge(commit ? commit.ci : null)}
          ${statusPill(note.status)}
          ${note.note ? `<span class="note-indicator" title="${escapeHtml(note.note)}">📝 ${escapeHtml(note.note.replace(/\s+/g, " "))}</span>` : ""}
        </div>
      </article>`;
  }

  function renderList() {
    const all = visibleRepos();
    const pinnedRepos = all.filter((r) => getNote(r.key).pinned);
    const rest = all.filter((r) => !getNote(r.key).pinned);

    const pinnedSection = $("#pinned-section");
    const repoSection = $("#repo-section");
    const pinnedList = $("#pinned-list");
    const repoList = $("#repo-list");

    pinnedSection.hidden = pinnedRepos.length === 0;
    $("#pinned-count").textContent = pinnedRepos.length ? `${pinnedRepos.length}개` : "";

    repoSection.hidden = state.accounts.length === 0 || all.length === 0;
    $("#repo-count").textContent = all.length ? `${all.length}개` : "";

    pinnedList.innerHTML = pinnedRepos.map((r) => repoCard(r, { pinned: true })).join("");
    repoList.innerHTML = rest.map((r) => repoCard(r)).join("");

    // 결과 안내
    const resultLine = $("#result-line");
    if (!state.accounts.length) {
      resultLine.textContent = "";
    } else if (state.search) {
      resultLine.textContent = `“${state.search}” 검색 결과 ${all.length}개`;
    } else {
      const total = state.prefs.hideForks ? state.repos.filter((r) => !r.isFork).length : state.repos.length;
      resultLine.textContent = `전체 ${total}개 중 ${all.length}개 표시`;
    }

    renderEmpty(all);
  }

  function renderEmpty(all) {
    const empty = $("#empty");
    if (state.loading) { empty.hidden = true; return; }
    if (!state.accounts.length) { empty.hidden = true; return; }

    if (all.length === 0) {
      empty.hidden = false;
      if (state.search) {
        empty.innerHTML = `<div class="empty-emoji">🔍</div><h3>검색 결과가 없습니다</h3>
          <p>다른 검색어를 입력하거나 계정 필터를 “전체”로 바꿔 보세요.</p>`;
      } else if (state.accountErrors.length === state.accounts.length && state.accounts.length) {
        empty.innerHTML = `<div class="empty-emoji">⚠️</div><h3>저장소를 불러오지 못했습니다</h3>
          <p>아래 계정 오류를 확인하세요. 토큰 권한(Contents·Issues·Pull requests 읽기)과 저장소 접근 범위를 점검한 뒤 새로고침하세요.</p>`;
      } else {
        empty.innerHTML = `<div class="empty-emoji">📦</div><h3>표시할 저장소가 없습니다</h3>
          <p>토큰의 저장소 접근 범위를 확인하거나, 설정에서 다른 계정을 추가해 보세요.</p>`;
      }
    } else {
      empty.hidden = true;
      empty.innerHTML = "";
    }
  }

  function renderChips() {
    const chips = $("#account-chips");
    if (!state.accounts.length) {
      chips.innerHTML = "";
      return;
    }
    const total = state.repos.filter((r) => !state.prefs.hideForks || !r.isFork).length;
    const parts = [
      `<button class="chip ${state.filter === "all" ? "is-active" : ""}" type="button" data-filter="all">
        전체 <span class="chip-count">${total}</span></button>`,
    ];
    for (const account of state.accounts) {
      const count = state.repos.filter(
        (r) => r.accountId === account.id && (!state.prefs.hideForks || !r.isFork)
      ).length;
      parts.push(`<button class="chip ${state.filter === account.id ? "is-active" : ""}" type="button"
        data-filter="${escapeHtml(account.id)}" title="@${escapeHtml(account.login || "")}">
        <span class="chip-dot" style="background:${account.color || "#6366f1"}"></span>
        ${escapeHtml(account.alias)} <span class="chip-count">${count}</span>
      </button>`);
    }
    chips.innerHTML = parts.join("");
  }

  function renderStats() {
    const stats = $("#stats");
    if (!state.accounts.length) {
      stats.innerHTML = "";
      return;
    }
    const total = state.repos.length;
    const priv = state.repos.filter((r) => r.isPrivate).length;
    const openPr = state.repos.reduce((sum, r) => sum + r.prs, 0);
    const openIssue = state.repos.reduce((sum, r) => sum + r.issues, 0);
    const ciFail = state.repos.filter((r) => r.commit && (r.commit.ci === "FAILURE" || r.commit.ci === "ERROR")).length;
    const ciPending = state.repos.filter((r) => r.commit && (r.commit.ci === "PENDING" || r.commit.ci === "EXPECTED")).length;
    const badAccounts = state.accounts.filter((a) => a.lastError).length;

    stats.innerHTML = `
      <div class="stat">
        <span class="stat-label">저장소</span>
        <span class="stat-value">${total}</span>
        <span class="stat-sub">공개 ${total - priv} · 비공개 ${priv}</span>
      </div>
      <div class="stat">
        <span class="stat-label">계정</span>
        <span class="stat-value">${state.accounts.length}</span>
        <span class="stat-sub">${badAccounts ? `오류 ${badAccounts}개` : "모두 연결됨"}</span>
      </div>
      <div class="stat">
        <span class="stat-label">열린 PR</span>
        <span class="stat-value">${openPr}</span>
        <span class="stat-sub">열린 이슈 ${openIssue}</span>
      </div>
      <div class="stat ${ciFail ? "is-alert" : ciPending ? "" : "is-good"}">
        <span class="stat-label">CI 실패</span>
        <span class="stat-value">${ciFail}</span>
        <span class="stat-sub">${ciPending ? `진행 중 ${ciPending}` : ciFail ? "확인 필요" : "실패 없음"}</span>
      </div>`;
  }

  function renderAccountErrors() {
    const box = $("#account-errors");
    if (!state.accountErrors.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = state.accountErrors
      .map(
        (e) => `<div class="error-row"><span aria-hidden="true">⚠️</span>
          <div><strong>${escapeHtml(e.alias)}</strong> (@${escapeHtml(e.login)}) — ${escapeHtml(e.message)}
          <br /><span style="color:var(--text-dim)">설정 → GitHub 계정에서 토큰을 확인하세요.</span></div></div>`
      )
      .join("");
  }

  function renderOnboarding() {
    const show = state.accounts.length === 0;
    $("#onboarding").hidden = !show;
    $("#controls").hidden = show;
    if (show) {
      $("#stats").innerHTML = "";
      $("#pinned-section").hidden = true;
      $("#repo-section").hidden = true;
      $("#empty").hidden = true;
      $("#account-errors").hidden = true;
    }
  }

  function renderLoading() {
    const loading = $("#loading");
    const show = state.loading && state.repos.length === 0;
    loading.hidden = !show;
    if (show) {
      $("#loading-text").textContent = `${state.accounts.length}개 계정에서 저장소를 불러오는 중…`;
    }
    $("#btn-refresh").disabled = state.syncing;
  }

  function setSyncStatusText(text, stateName = "") {
    const node = $("#sync-status");
    if (!node) return;
    node.dataset.state = stateName;
    node.innerHTML = `<span class="sdot" aria-hidden="true"></span><span>${escapeHtml(text)}</span>`;
  }

  function renderSyncStatus() {
    if (state.syncing) {
      setSyncStatusText("GitHub에서 불러오는 중…", "busy");
      return;
    }
    if (gistBusy || state.gistSyncing) {
      setSyncStatusText("GitHub Gist에 동기화하는 중…", "busy");
      return;
    }
    if (pushing) {
      setSyncStatusText("시트에 저장하는 중…", "busy");
      return;
    }
    const mode = activeMode();
    const dirtyCount = Object.values(state.notes).filter((n) => n && n.dirty).length;
    const quick = $("#btn-quick-gist");
    const quickSep = $("[data-quick-gist-sep]");
    const canQuick = Boolean(state.accounts.length) && mode === "";
    if (quick) quick.hidden = !canQuick;
    if (quickSep) quickSep.hidden = !canQuick;

    if (state.sheet.error) {
      setSyncStatusText(state.sheet.error, "error");
      return;
    }
    if (mode === "gist") {
      const at = state.sheet.lastSyncAt ? `${timeAgo(state.sheet.lastSyncAt)} 동기화` : "연결됨";
      setSyncStatusText(
        dirtyCount ? `GitHub Gist · ${at} · 미전송 ${dirtyCount}건` : `GitHub Gist · ${at}`,
        dirtyCount ? "busy" : "ok"
      );
      return;
    }
    if (mode === "sheets") {
      const at = state.sheet.lastSyncAt ? `${timeAgo(state.sheet.lastSyncAt)} 동기화` : "연결됨";
      setSyncStatusText(
        dirtyCount ? `시트 · ${at} · 미전송 ${dirtyCount}건` : `Google 시트 · ${at}`,
        dirtyCount ? "busy" : "ok"
      );
      return;
    }
    if (state.accounts.length) {
      setSyncStatusText(
        state.prefs.gistAuto !== false
          ? "로컬 저장 중 · GitHub Gist 자동 동기화 대기"
          : "로컬 저장 중 · Gist·시트 동기화 미연결",
        ""
      );
    } else {
      setSyncStatusText("로컬 저장 중 · 동기화 DB 미연결", "");
    }
  }

  function render() {
    renderOnboarding();
    if (state.filter !== "all" && !state.accounts.some((a) => a.id === state.filter)) {
      state.filter = "all";
    }
    renderStats();
    renderChips();
    renderList();
    renderAccountErrors();
    renderSyncStatus();
    renderLoading();
    const selected = $("#sort");
    if (selected) selected.value = state.prefs.sort;
    renderSyncPanel();
    renderAccountList();
    renderThemeButtons();
  }

  /* ---------------------------------------------------------
     Detail dialog
     --------------------------------------------------------- */
  function findRepo(key) {
    return state.repos.find((r) => r.key === key) || null;
  }

  function openDetail(key) {
    const repo = findRepo(key);
    if (!repo) return;
    state.detailKey = key;
    renderDetail(repo);
    const dialog = $("#detail-dialog");
    if (!dialog.open) dialog.showModal();
    document.body.classList.add("no-scroll");
    setTimeout(() => {
      const closeBtn = $("#detail-panel [data-close-detail]");
      if (closeBtn) closeBtn.focus({ preventScroll: true });
    }, 40);
  }

  function closeDetail() {
    const dialog = $("#detail-dialog");
    if (dialog.open) dialog.close();
    state.detailKey = null;
    document.body.classList.remove("no-scroll");
    renderList();
  }

  function detailSaveLabel(note) {
    const mode = activeMode();
    if (!mode) return { text: "이 브라우저에만 저장됨", state: "local" };
    const where = mode === "gist" ? "Gist" : "시트";
    if (!hasNoteData(note)) return { text: "메모 없음", state: "" };
    if (note.dirty) return { text: `${where} 전송 대기 중…`, state: "pending" };
    return { text: `${where}에 저장됨 · ${timeAgo(note.updatedAt)}`, state: "saved" };
  }

  function renderDetail(repo) {
    const note = getNote(repo.key);
    const commit = repo.commit;
    const ci = commit ? commit.ci : null;
    const save = detailSaveLabel(note);
    const statusButtons = [
      `<button type="button" class="status-opt ${!note.status ? "is-on" : ""}" data-status=""
        style="--sc:#94a3b8"><span class="pt" style="background:#94a3b8"></span>미지정</button>`,
      ...STATUSES.map(
        (s) => `<button type="button" class="status-opt ${note.status === s.id ? "is-on" : ""}"
          data-status="${s.id}" style="--sc:${s.color}">
          <span class="pt" style="background:${s.color}"></span>${escapeHtml(s.label)}</button>`
      ),
    ].join("");

    $("#detail-panel").innerHTML = `
      <div class="detail-close-row">
        <button class="icon-btn" type="button" data-close-detail aria-label="닫기">✕</button>
      </div>
      <header class="detail-head">
        <div class="detail-title-row">
          <span class="owner-badge" style="background:${repo.accountColor || "#6366f1"}1f;color:${repo.accountColor || "#6366f1"}">
            <span class="chip-dot" style="background:${repo.accountColor || "#6366f1"}"></span>${escapeHtml(repo.accountAlias)}
          </span>
          <h2 id="detail-heading">${escapeHtml(repo.name)}</h2>
        </div>
        <div class="detail-sub">
          <span>${escapeHtml(repo.nameWithOwner)}</span>
          <span class="vis-badge">${repo.isPrivate ? "🔒 비공개" : "공개"}</span>
          ${repo.isFork ? '<span class="fork-tag">fork</span>' : ""}
          ${repo.isArchived ? '<span class="archived-tag">보관됨</span>' : ""}
        </div>
        ${repo.description ? `<p class="detail-desc">${escapeHtml(repo.description)}</p>` : ""}
      </header>

      <div class="detail-grid">
        <div class="detail-cell"><span class="dt">언어</span><span class="dd">${
          repo.language
            ? `<span class="lang-dot" style="background:${escapeHtml(repo.language.color)};display:inline-block;margin-right:5px"></span>${escapeHtml(repo.language.name)}`
            : "—"
        }</span></div>
        <div class="detail-cell"><span class="dt">별</span><span class="dd">★ ${repo.stars}</span></div>
        <div class="detail-cell"><span class="dt">기본 브랜치</span><span class="dd">${escapeHtml(repo.branch || "—")}</span></div>
        <div class="detail-cell"><span class="dt">최근 푸시</span><span class="dd" title="${escapeHtml(dateTime(repo.pushedAt))}">${timeAgo(repo.pushedAt)}</span></div>
        <div class="detail-cell"><span class="dt">CI</span><span class="dd">${
          ci === "SUCCESS" ? "통과" : ci === "FAILURE" || ci === "ERROR" ? "실패" : ci === "PENDING" || ci === "EXPECTED" ? "진행 중" : "없음"
        }</span></div>
        <div class="detail-cell"><span class="dt">열린 이슈</span><span class="dd">${repo.issues}</span></div>
        <div class="detail-cell"><span class="dt">열린 PR</span><span class="dd">${repo.prs}</span></div>
        <div class="detail-cell"><span class="dt">소유 계정</span><span class="dd">@${escapeHtml(repo.login)}</span></div>
      </div>

      <div class="detail-commit">
        <span class="dt" style="font-size:.7rem;color:var(--text-faint);font-weight:600">최신 커밋 ${
          commit ? escapeHtml(commit.oid.slice(0, 7)) : ""
        }</span>
        <span class="msg">${escapeHtml(commit ? commit.message || "(커밋 메시지 없음)" : "커밋 정보를 가져오지 못했습니다")}</span>
        <span class="row">${commit && commit.date ? `${escapeHtml(dateTime(commit.date))} · ${timeAgo(commit.date)}` : ""} ${
          commit ? ciBadge(commit.ci) : ""
        }</span>
      </div>

      <div class="detail-links">
        <a class="chip-link" href="${escapeHtml(validGitHubUrl(repo.url))}" target="_blank" rel="noopener">GitHub 열기 ↗</a>
        <a class="chip-link" href="${escapeHtml(validGitHubUrl(repo.url))}/issues" target="_blank" rel="noopener">이슈 ${repo.issues}</a>
        <a class="chip-link" href="${escapeHtml(validGitHubUrl(repo.url))}/pulls" target="_blank" rel="noopener">PR ${repo.prs}</a>
        <a class="chip-link" href="${escapeHtml(validGitHubUrl(repo.url))}/actions" target="_blank" rel="noopener">Actions</a>
      </div>

      <div class="editor">
        <span class="editor-label">진행 상태</span>
        <div class="status-picker" role="group" aria-label="진행 상태">${statusButtons}</div>

        <label class="pin-check">
          <input type="checkbox" id="detail-pin" ${note.pinned ? "checked" : ""} />
          <span>📌 목록 맨 위에 핀 고정</span>
        </label>

        <label class="editor-label" for="note-input">메모</label>
        <textarea id="note-input" class="note-input" maxlength="20000" placeholder="이 저장소에서 할 일, 결정 사항, 참고 링크를 적어 두세요. 폰과 PC에서 함께 보입니다.">${escapeHtml(note.note)}</textarea>
        <div class="editor-foot">
          <span class="save-state" id="detail-save-state" data-state="${save.state}">${escapeHtml(save.text)}</span>
          <button type="button" class="text-danger-btn" data-clear-note>메모 비우기</button>
        </div>
      </div>`;

    const pinBox = $("#detail-pin");
    if (pinBox) {
      pinBox.addEventListener("change", () => {
        setNote(repo.key, { pinned: pinBox.checked });
        toast(pinBox.checked ? "핀 고정했습니다" : "핀 고정을 해제했습니다", "", 1400);
      });
    }

    const noteInput = $("#note-input");
    if (noteInput) {
      let t = null;
      noteInput.addEventListener("input", () => {
        clearTimeout(t);
        t = setTimeout(() => {
          const value = noteInput.value;
          if (!value.trim()) {
            setNote(repo.key, { note: "" });
          } else {
            setNote(repo.key, { note: value });
          }
        }, 400);
      });
      noteInput.addEventListener("blur", () => {
        clearTimeout(t);
        const value = noteInput.value;
        const current = getNote(repo.key);
        if (value !== current.note) setNote(repo.key, { note: value });
      });
    }

    $$("#detail-panel .status-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const statusId = btn.dataset.status;
        setNote(repo.key, { status: statusId });
        $$("#detail-panel .status-opt").forEach((b) => b.classList.toggle("is-on", b === btn));
      });
    });

    const clearBtn = $("#detail-panel [data-clear-note]");
    if (clearBtn) clearBtn.addEventListener("click", () => clearNoteText(repo.key));

    const closeBtn = $("#detail-panel [data-close-detail]");
    if (closeBtn) closeBtn.addEventListener("click", closeDetail);
  }

  function updateDetailSaveState() {
    if (!state.detailKey) return;
    const node = $("#detail-save-state");
    if (!node) return;
    const save = detailSaveLabel(getNote(state.detailKey));
    node.textContent = save.text;
    node.dataset.state = save.state;
  }

  /* ---------------------------------------------------------
     Settings — accounts
     --------------------------------------------------------- */
  function accountInitial(account) {
    const base = account.alias || account.login || "?";
    return escapeHtml(base.slice(0, 1).toUpperCase());
  }

  function renderAccountList() {
    const box = $("#account-list");
    if (!box) return;
    if (!state.accounts.length) {
      box.innerHTML = `<p class="section-help">아직 연결한 계정이 없습니다. 아래에서 첫 계정을 추가하세요.</p>`;
      return;
    }
    box.innerHTML = state.accounts
      .map((account) => {
        const avatar = account.avatarUrl
          ? `<img src="${escapeHtml(account.avatarUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
          : accountInitial(account);
        const tokenTail = account.token ? `••••${escapeHtml(String(account.token).slice(-4))}` : "토큰 없음";
        const err = account.lastError
          ? `<span class="badge badge-bad">오류</span>`
          : `<span class="badge badge-muted">연결됨</span>`;
        return `<div class="account-row">
          <span class="avatar">${avatar}</span>
          <span class="account-main">
            <strong>${escapeHtml(account.alias)} ${err}</strong>
            <small>@${escapeHtml(account.login || "확인 안 됨")} · ${tokenTail}</small>
          </span>
          <span class="account-actions">
            <button class="btn btn-mini" type="button" data-edit-account="${escapeHtml(account.id)}">수정</button>
            <button class="btn btn-mini" type="button" data-del-account="${escapeHtml(account.id)}">삭제</button>
          </span>
        </div>`;
      })
      .join("");
  }

  function resetAccountForm() {
    state.editingAccountId = "";
    $("#account-id").value = "";
    $("#account-alias").value = "";
    $("#account-token").value = "";
    $("#account-token").type = "password";
    $("#btn-toggle-token").textContent = "보기";
    $("#account-form-title").textContent = "계정 추가";
    $("#account-save").textContent = "연결하고 저장";
    $("#account-reset").hidden = true;
    $("#token-required").hidden = false;
    $("#account-form-status").textContent = "";
    $("#account-form-status").className = "form-status";
  }

  function setFormStatus(sel, text, kind = "") {
    const node = $(sel);
    if (!node) return;
    node.textContent = text;
    node.className = `form-status${kind ? ` is-${kind}` : ""}`;
  }

  async function handleAccountSubmit(event) {
    event.preventDefault();
    const alias = $("#account-alias").value.trim();
    const tokenInput = $("#account-token").value.trim();
    const editing = state.editingAccountId
      ? state.accounts.find((a) => a.id === state.editingAccountId)
      : null;

    if (!alias) {
      setFormStatus("#account-form-status", "별칭을 입력하세요.", "err");
      $("#account-alias").focus();
      return;
    }
    if (!editing && !tokenInput) {
      setFormStatus("#account-form-status", "토큰을 입력하세요.", "err");
      $("#account-token").focus();
      return;
    }
    if (tokenInput && !/^(gh[pousr]_|github_pat_)/.test(tokenInput)) {
      setFormStatus("#account-form-status", "GitHub 토큰 형식이 아닙니다 (github_pat_… 또는 ghp_…).", "err");
      $("#account-token").focus();
      return;
    }

    const saveBtn = $("#account-save");
    saveBtn.disabled = true;
    setFormStatus("#account-form-status", "GitHub에 연결하는 중…", "busy");

    try {
      let viewer = null;
      if (tokenInput) {
        viewer = await fetchViewer(tokenInput);
      }
      if (viewer) {
        const duplicate = state.accounts.find(
          (a) => a.id !== (editing ? editing.id : "") &&
            (a.login || "").toLowerCase() === viewer.login.toLowerCase()
        );
        if (duplicate) {
          throw new Error(`이미 추가된 계정입니다 (@${viewer.login}, 별칭 “${duplicate.alias}”).`);
        }
      }

      let successMessage = "";
      if (editing) {
        editing.alias = alias;
        if (tokenInput) editing.token = tokenInput;
        if (viewer) {
          editing.login = viewer.login;
          editing.name = viewer.name || "";
          editing.avatarUrl = viewer.avatarUrl || "";
          editing.lastError = "";
        }
        successMessage = `“${alias}” 계정을 수정했습니다.`;
      } else {
        state.accounts.push({
          id: uid(),
          alias,
          token: tokenInput,
          login: viewer.login,
          name: viewer.name || "",
          avatarUrl: viewer.avatarUrl || "",
          color: ACCOUNT_COLORS[state.accounts.length % ACCOUNT_COLORS.length],
          addedAt: new Date().toISOString(),
          lastError: "",
        });
        successMessage = `@${viewer.login} 연결 완료!`;
      }

      persistAccounts();
      resetAccountForm();
      setFormStatus("#account-form-status", successMessage, "ok");
      render();
      refreshAll();
      // 토큰만 있으면 Gist 자동 동기화를 이어간다.
      if (activeMode() === "gist") gistSync({ quiet: true });
      else maybeAutoGist();
    } catch (err) {
      setFormStatus("#account-form-status", err.message || "연결하지 못했습니다.", "err");
    } finally {
      saveBtn.disabled = false;
    }
  }

  function editAccount(id) {
    const account = state.accounts.find((a) => a.id === id);
    if (!account) return;
    state.editingAccountId = id;
    $("#account-id").value = id;
    $("#account-alias").value = account.alias;
    $("#account-token").value = "";
    $("#account-form-title").textContent = `계정 수정 — @${account.login || account.alias}`;
    $("#account-save").textContent = "변경 저장";
    $("#account-reset").hidden = false;
    $("#token-required").hidden = true;
    setFormStatus("#account-form-status", "토큰을 바꾸려면 새 토큰을 입력하세요.", "");
    $("#account-form").scrollIntoView({ behavior: "smooth", block: "nearest" });
    $("#account-alias").focus();
  }

  function deleteAccount(id) {
    const account = state.accounts.find((a) => a.id === id);
    if (!account) return;
    if (!confirm(`“${account.alias}” (@${account.login || "?"}) 계정을 삭제할까요?\n이 브라우저의 토큰이 지워지고, 해당 저장소가 목록에서 빠집니다. 메모는 유지됩니다.`)) {
      return;
    }
    state.accounts = state.accounts.filter((a) => a.id !== id);
    state.repos = state.repos.filter((r) => r.accountId !== id);
    if (state.sheet.gistAccountId === id) {
      // 동기화 DB 계정을 지우면 Gist 연결도 끊고 로컬 보관으로 돌아간다.
      state.sheet.mode = "";
      state.sheet.gistId = "";
      state.sheet.gistUrl = "";
      state.sheet.gistAccountId = "";
      state.sheet.connectedAt = null;
      state.sheet.lastSyncAt = null;
      state.sheet.itemCount = 0;
      state.sheet.error = "";
      state.sheet.warning = "";
      persistSheet();
    }
    persistAccounts();
    persistCache();
    if (state.filter === id) state.filter = "all";
    render();
    toast("계정을 삭제했습니다");
  }

  /* ---------------------------------------------------------
     Settings — sync panel (Gist / Sheets)
     --------------------------------------------------------- */
  function currentSyncView() {
    if (state.syncView === "gist" || state.syncView === "sheets") return state.syncView;
    return state.sheet.mode === "sheets" ? "sheets" : "gist";
  }

  function renderSyncView() {
    const view = currentSyncView();
    $$("[data-sync-mode]").forEach((btn) => {
      const on = btn.dataset.syncMode === view;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-checked", String(on));
    });
    $$("[data-sync-view]").forEach((el) => {
      el.hidden = el.dataset.syncView !== view;
    });
  }

  function renderSyncPanel() {
    renderSyncView();
    renderGistPanel();
    renderSheetPanel();
  }

  function activeGistStateHtml() {
    const conn = state.sheet;
    const account = pickGistAccount(conn.gistAccountId);
    const link = conn.gistUrl
      ? `<a class="ss-url" href="${escapeHtml(conn.gistUrl)}" target="_blank" rel="noopener">${escapeHtml(conn.gistUrl)}</a>`
      : `<span class="ss-url">Gist ID ${escapeHtml(conn.gistId)}</span>`;
    return `
      <span class="ss-head"><span aria-hidden="true">✅</span> GitHub 비공개 Gist에 연결됨</span>
      ${link}
      <span class="ss-head" style="font-weight:600;font-size:.8rem;color:var(--text-faint)">
        ${account ? `${escapeHtml(account.alias)} (@${escapeHtml(account.login || "?")}) · ` : ""}연결 ${conn.connectedAt ? escapeHtml(timeAgo(conn.connectedAt)) : "—"} · 마지막 동기화 ${conn.lastSyncAt ? escapeHtml(timeAgo(conn.lastSyncAt)) : "—"}
      </span>
      ${conn.warning ? `<span class="ss-url" style="color:var(--warn)">⚠️ ${escapeHtml(conn.warning)}</span>` : ""}`;
  }

  function renderGistPanel() {
    const stateBox = $("#gist-state");
    if (!stateBox) return;

    if (activeMode() === "gist") {
      stateBox.className = "sheet-state is-on";
      stateBox.innerHTML = activeGistStateHtml();
    } else if (state.sheet.error) {
      stateBox.className = "sheet-state is-err";
      stateBox.innerHTML = `<span class="ss-head"><span aria-hidden="true">⚠️</span> Gist 자동 동기화를 시작하지 못했습니다</span>
        <span class="ss-url">${escapeHtml(state.sheet.error)}</span>`;
    } else {
      stateBox.className = "sheet-state";
      stateBox.innerHTML = `<span class="ss-head"><span aria-hidden="true">🔒</span> 아직 연결하지 않았습니다</span>
        <span class="ss-url">GitHub 토큰만 있으면 비공개 Gist를 자동으로 찾거나 만들어 동기화합니다. 아래에서 계정을 고르고 “Gist 자동 연결”을 누르면 끝입니다.</span>`;
    }

    const select = $("#gist-account");
    if (select) {
      const current = select.value || state.sheet.gistAccountId || (state.accounts[0] ? state.accounts[0].id : "");
      if (!state.accounts.length) {
        select.innerHTML = `<option value="">GitHub 계정을 먼저 추가하세요</option>`;
        select.disabled = true;
      } else {
        select.innerHTML = state.accounts
          .map(
            (a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.alias)} · @${escapeHtml(a.login || "확인 안 됨")}${a.token ? "" : " (토큰 없음)"}</option>`
          )
          .join("");
        select.disabled = false;
        if (state.accounts.some((a) => a.id === current)) select.value = current;
      }
    }

    const connectBtn = $("#gist-connect");
    if (connectBtn) {
      connectBtn.textContent = activeMode() === "gist" ? "Gist 다시 확인" : "Gist 자동 연결";
      connectBtn.disabled = !state.accounts.some((a) => a.token);
    }
    const disconnectBtn = $("#gist-disconnect");
    if (disconnectBtn) disconnectBtn.hidden = activeMode() !== "gist";
    const auto = $("#gist-auto");
    if (auto) auto.checked = state.prefs.gistAuto !== false;

    const last = $("#gist-last-sync");
    if (last) last.textContent = state.sheet.lastSyncAt ? timeAgo(state.sheet.lastSyncAt) : "—";
    const count = $("#gist-item-count");
    if (count) {
      const total = Object.keys(state.notes).length;
      const dirtyCount = Object.values(state.notes).filter((n) => n && n.dirty).length;
      count.textContent = total ? `${total}개${dirtyCount ? ` (미전송 ${dirtyCount})` : ""}` : "0개";
    }
    const link = $("#gist-link");
    if (link) {
      link.innerHTML = state.sheet.gistUrl
        ? `<a class="link-btn" href="${escapeHtml(state.sheet.gistUrl)}" target="_blank" rel="noopener">Gist 열기 ↗</a>`
        : "—";
    }
  }

  function renderSheetPanel() {
    const stateBox = $("#sheet-state");
    if (!stateBox) return;
    const active = activeMode() === "sheets";
    if (state.sheet.url) {
      stateBox.className = active ? "sheet-state is-on" : "sheet-state";
      stateBox.innerHTML = `
        <span class="ss-head"><span aria-hidden="true">${active ? "✅" : "🗃️"}</span> ${active ? "Google 시트에 연결됨" : "Google 시트가 저장되어 있습니다"}</span>
        <span class="ss-url">${escapeHtml(state.sheet.url)}</span>
        <span class="ss-head" style="font-weight:600;font-size:.8rem;color:var(--text-faint)">
          연결 ${state.sheet.connectedAt ? escapeHtml(timeAgo(state.sheet.connectedAt)) : "—"} · 마지막 동기화 ${state.sheet.lastSyncAt ? escapeHtml(timeAgo(state.sheet.lastSyncAt)) : "—"}
        </span>
        ${active ? "" : `<span class="ss-url">지금은 GitHub Gist 모드를 쓰고 있습니다. 이 시트를 쓰려면 아래 “저장하고 동기화”를 다시 누르세요.</span>`}`;
      const urlField = $("#sheet-url");
      if (document.activeElement !== urlField) urlField.value = state.sheet.url;
      $("#sheet-disconnect").hidden = false;
    } else {
      stateBox.className = "sheet-state";
      stateBox.innerHTML = `
        <span class="ss-head"><span aria-hidden="true">🗃️</span> 아직 연결하지 않았습니다</span>
        <span class="ss-url">지금은 이 브라우저(localStorage)에만 저장됩니다. 아래 3단계로 Google 시트를 DB로 연결하면 폰·PC가 함께 동기화됩니다.</span>`;
      $("#sheet-disconnect").hidden = true;
    }
    const last = $("#sheet-last-sync");
    if (last) last.textContent = state.sheet.lastSyncAt ? timeAgo(state.sheet.lastSyncAt) : "—";
    const count = $("#sheet-item-count");
    if (count) {
      const dirtyCount = Object.values(state.notes).filter((n) => n && n.dirty).length;
      const total = Object.keys(state.notes).length;
      count.textContent = total ? `${total}개${dirtyCount ? ` (미전송 ${dirtyCount})` : ""}` : "0개";
    }
  }

  async function handleSheetTest() {
    const url = normalizeSheetUrl($("#sheet-url").value);
    if (!url) {
      setFormStatus("#sheet-form-status", "웹 앱 URL을 붙여넣으세요.", "err");
      return;
    }
    const urlError = validateSheetUrl(url);
    if (urlError) {
      setFormStatus("#sheet-form-status", urlError, "err");
      return;
    }
    const btn = $("#sheet-test");
    btn.disabled = true;
    setFormStatus("#sheet-form-status", "연결 테스트 중…", "busy");
    try {
      const pong = await sheetPing(url);
      const items = await sheetList(url);
      setFormStatus(
        "#sheet-form-status",
        `연결 성공! 시트 “${pong.sheet || "notes"}” · 저장된 항목 ${items.length}개`,
        "ok"
      );
    } catch (err) {
      setFormStatus(
        "#sheet-form-status",
        `실패: ${err.message || "연결할 수 없습니다"} — 배포 액세스가 “모든 사용자”인지, URL이 /exec로 끝나는지 확인하세요.`,
        "err"
      );
    } finally {
      btn.disabled = false;
    }
  }

  async function handleSheetSave(event) {
    event.preventDefault();
    const url = normalizeSheetUrl($("#sheet-url").value);
    if (!url) {
      setFormStatus("#sheet-form-status", "웹 앱 URL을 붙여넣으세요.", "err");
      return;
    }
    const btn = $("#sheet-save");
    btn.disabled = true;
    setFormStatus("#sheet-form-status", "연결 확인 중…", "busy");
    try {
      await sheetPing(url);
      const wasConnected = Boolean(state.sheet.url);
      state.sheet.url = url;
      state.sheet.mode = "sheets";
      state.sheet.error = "";
      state.sheet.connectedAt = wasConnected ? state.sheet.connectedAt : new Date().toISOString();
      state.sheet.lastSyncAt = new Date().toISOString();
      persistSheet();
      const merged = await pullFromSheet({ quiet: true });
      // 로컬에만 있던(또는 더 최신인) 메모를 시트로 올린다.
      const pushed = await pushAllNotes({ quiet: true });
      state.syncView = "sheets";
      render();
      setFormStatus(
        "#sheet-form-status",
        `연결 완료 · 시트에서 ${merged}개 병합${pushed ? " · 로컬 항목 전송 완료" : ""}`,
        "ok"
      );
      toast("Google 시트에 연결했습니다", "ok");
    } catch (err) {
      setFormStatus("#sheet-form-status", `연결 실패: ${err.message || "오류"}`, "err");
    } finally {
      btn.disabled = false;
    }
  }

  function handleSheetDisconnect() {
    if (!confirm("Google 시트 연결을 해제할까요?\n메모는 이 브라우저에 남고, 시트의 내용은 그대로 유지됩니다.")) return;
    state.sheet.mode = "";
    state.sheet.url = "";
    state.sheet.connectedAt = null;
    state.sheet.lastSyncAt = null;
    state.sheet.itemCount = 0;
    state.sheet.error = "";
    persistSheet();
    if ($("#sheet-url")) $("#sheet-url").value = "";
    setFormStatus("#sheet-form-status", "연결을 해제했습니다. 이제 로컬에만 저장됩니다.", "");
    render();
  }

  async function syncNow() {
    if (!state.sheet.url) {
      setFormStatus("#sheet-form-status", "먼저 시트를 연결하세요.", "err");
      return;
    }
    if (activeMode() !== "sheets") {
      setFormStatus(
        "#sheet-form-status",
        "지금은 GitHub Gist 모드입니다. 시트 모드를 쓰려면 “저장하고 동기화”를 누르세요.",
        "err"
      );
      return;
    }
    const btn = $("#btn-sync-now");
    btn.disabled = true;
    try {
      const merged = await pullFromSheet({ quiet: true });
      const pushed = await pushDirty({ quiet: true });
      render();
      toast(
        `동기화 완료 — 시트에서 ${merged}개 병합${pushed ? ", 로컬 항목 전송" : ""}`,
        "ok"
      );
    } catch (err) {
      toast("동기화하지 못했습니다", "err");
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------------------------------------------------
     Settings — Gist handlers
     --------------------------------------------------------- */
  async function handleGistConnect() {
    state.sheet.error = "";
    state.prefs.gistAuto = true;
    persistPrefs();
    state.syncView = "gist";
    const select = $("#gist-account");
    const accountId = select ? select.value : "";
    renderSyncPanel();
    await gistConnect({ accountId });
  }

  async function handleGistSyncNow() {
    if (activeMode() !== "gist") {
      await handleGistConnect();
      return;
    }
    const btn = $("#gist-sync-now");
    if (btn) btn.disabled = true;
    await gistSync({ quiet: false });
    if (btn) btn.disabled = false;
  }

  function handleGistDisconnect() {
    if (
      !confirm(
        "GitHub Gist 동기화 연결을 해제할까요?\n메모는 이 브라우저에 남고, Gist는 GitHub 계정에 그대로 남습니다."
      )
    ) {
      return;
    }
    state.sheet.mode = "";
    state.sheet.gistId = "";
    state.sheet.gistUrl = "";
    state.sheet.gistAccountId = "";
    state.sheet.connectedAt = null;
    state.sheet.lastSyncAt = null;
    state.sheet.itemCount = 0;
    state.sheet.error = "";
    state.sheet.warning = "";
    state.prefs.gistAuto = false;
    persistSheet();
    persistPrefs();
    setFormStatus("#gist-form-status", "연결을 해제했습니다. 이제 로컬에만 저장됩니다.", "");
    render();
  }

  async function handleGistAccountChange() {
    const select = $("#gist-account");
    if (!select) return;
    const nextId = select.value;
    if (activeMode() === "gist" && nextId !== state.sheet.gistAccountId) {
      const account = state.accounts.find((a) => a.id === nextId);
      const ok = confirm(
        `“${account ? account.alias : nextId}” 계정의 비공개 Gist로 동기화를 옮길까요?\n그 계정에 RepoHub Gist가 없으면 새로 만듭니다. 메모는 두 Gist 사이에서 최신 우선으로 병합됩니다.`
      );
      if (!ok) {
        if (select) select.value = state.sheet.gistAccountId;
        return;
      }
    }
    state.sheet.gistAccountId = nextId;
    persistSheet();
    if (activeMode() === "gist") {
      await gistConnect({ accountId: nextId });
    }
  }

  function handleGistAutoChange(event) {
    state.prefs.gistAuto = Boolean(event.target.checked);
    persistPrefs();
    renderSyncStatus();
    if (state.prefs.gistAuto && activeMode() !== "gist") {
      maybeAutoGist();
    }
  }

  /* ---------------------------------------------------------
     Settings — data / about
     --------------------------------------------------------- */
  function exportData() {
    const payload = {
      app: "RepoHub",
      version: 1,
      exportedAt: new Date().toISOString(),
      accounts: state.accounts.map((a) => ({
        alias: a.alias,
        login: a.login,
        name: a.name,
        avatarUrl: a.avatarUrl,
        color: a.color,
        addedAt: a.addedAt,
      })),
      notes: state.notes,
      sync: {
        mode: state.sheet.mode,
        sheetUrl: state.sheet.url,
        gistId: state.sheet.gistId,
        gistUrl: state.sheet.gistUrl,
      },
      sheetUrl: state.sheet.url,
      prefs: state.prefs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const date = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `repohub-backup-${date}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast("백업 파일을 내려받았습니다 (토큰 제외)", "ok");
  }

  async function importData(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || typeof data !== "object") throw new Error("형식이 올바르지 않습니다.");
      let noteCount = 0;
      if (data.notes && typeof data.notes === "object") {
        for (const [key, value] of Object.entries(data.notes)) {
          if (!value || typeof value !== "object") continue;
          const incoming = {
            key,
            status: STATUS_MAP[value.status] ? value.status : "",
            pinned: Boolean(value.pinned),
            note: typeof value.note === "string" ? value.note : "",
            updatedAt: value.updatedAt || new Date().toISOString(),
            dirty: false,
          };
          const local = state.notes[key];
          if (!local || (Date.parse(incoming.updatedAt) || 0) >= (Date.parse(local.updatedAt) || 0)) {
            state.notes[key] = incoming;
            noteCount += 1;
          }
        }
        persistNotes();
      }
      if (data.prefs && typeof data.prefs === "object") {
        state.prefs = { ...state.prefs, ...data.prefs };
        persistPrefs();
        applyTheme();
      }
      render();
      toast(`백업에서 메모 ${noteCount}개를 가져왔습니다`, "ok");
    } catch (err) {
      toast(`가져오기 실패: ${err.message || "파일을 읽지 못했습니다"}`, "err", 3400);
    }
  }

  function resetLocal() {
    if (!confirm("이 브라우저의 RepoHub 데이터(계정·토큰·메모·동기화 연결)를 모두 지울까요?\nGitHub Gist와 Google 시트의 내용은 지워지지 않습니다.")) {
      return;
    }
    Object.values(LS).forEach((key) => localStorage.removeItem(key));
    location.reload();
  }

  async function copyCodeGs() {
    const status = $("#copy-status");
    const fail = () => {
      if (status) { status.textContent = "복사 실패 — 미리보기를 열어 직접 복사하세요"; status.className = "form-status is-err"; }
      window.open("apps-script/Code.gs", "_blank", "noopener");
    };
    try {
      let text = window.__codeGsCache;
      if (!text) {
        const res = await fetch("apps-script/Code.gs", { cache: "no-cache" });
        if (!res.ok) throw new Error("fetch failed");
        text = await res.text();
        window.__codeGsCache = text;
      }
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand("copy");
        area.remove();
        if (!ok) throw new Error("copy failed");
      }
      if (status) { status.textContent = "복사됨! Apps Script 편집기에 붙여넣으세요."; status.className = "form-status is-ok"; }
      toast("Code.gs를 복사했습니다", "ok");
    } catch {
      fail();
    }
  }

  /* ---------------------------------------------------------
     Theme
     --------------------------------------------------------- */
  function applyTheme() {
    const theme = ["auto", "light", "dark"].includes(state.prefs.theme) ? state.prefs.theme : "auto";
    document.documentElement.dataset.theme = theme;
    renderThemeButtons();
  }

  function renderThemeButtons() {
    $$("[data-theme-opt]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.themeOpt === state.prefs.theme);
      btn.setAttribute("aria-pressed", String(btn.dataset.themeOpt === state.prefs.theme));
    });
  }

  /* ---------------------------------------------------------
     Settings tabs / dialog
     --------------------------------------------------------- */
  function openSettings(tab = "accounts") {
    if (tab === "sheet") state.syncView = state.sheet.mode === "sheets" ? "sheets" : "gist";
    renderAccountList();
    renderSyncPanel();
    renderThemeButtons();
    selectTab(tab);
    const dialog = $("#settings-dialog");
    if (!dialog.open) dialog.showModal();
    document.body.classList.add("no-scroll");
  }

  function closeSettings() {
    const dialog = $("#settings-dialog");
    if (dialog.open) dialog.close();
    document.body.classList.remove("no-scroll");
    resetAccountForm();
  }

  function selectTab(name) {
    $$(".tab").forEach((tab) => {
      const active = tab.dataset.tab === name;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    $$(".tab-panel").forEach((panel) => {
      const active = panel.dataset.panel === name;
      panel.classList.toggle("is-active", active);
      panel.hidden = !active;
    });
  }

  /* ---------------------------------------------------------
     Events
     --------------------------------------------------------- */
  function bindEvents() {
    // 헤더
    $("#btn-refresh").addEventListener("click", () => {
      if (!state.accounts.length) { openSettings("accounts"); return; }
      refreshAll({ manual: true });
    });
    $("#btn-settings").addEventListener("click", () => openSettings("accounts"));
    $("#btn-open-settings").addEventListener("click", () => openSettings("sheet"));
    $("#btn-onboarding-add").addEventListener("click", () => openSettings("accounts"));

    // 검색
    const search = $("#search");
    search.addEventListener("input", () => {
      state.search = search.value;
      $("#search-clear").hidden = !search.value;
      renderList();
    });
    search.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        search.value = "";
        state.search = "";
        $("#search-clear").hidden = true;
        renderList();
      }
    });
    $("#search-clear").addEventListener("click", () => {
      search.value = "";
      state.search = "";
      $("#search-clear").hidden = true;
      search.focus();
      renderList();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (document.activeElement && document.activeElement.tagName) || "";
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (document.activeElement && document.activeElement.isContentEditable);
        if (!typing && !$("#settings-dialog").open && !$("#detail-dialog").open) {
          e.preventDefault();
          search.focus();
        }
      }
    });

    $("#sort").addEventListener("change", (e) => {
      state.prefs.sort = e.target.value;
      persistPrefs();
      renderList();
    });

    $("#account-chips").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-filter]");
      if (!chip) return;
      state.filter = chip.dataset.filter;
      renderChips();
      renderList();
    });

    // 카드 (이벤트 위임)
    const onListClick = (e) => {
      const pin = e.target.closest("[data-pin]");
      if (pin) {
        e.stopPropagation();
        const key = pin.dataset.pin;
        const note = getNote(key);
        setNote(key, { pinned: !note.pinned });
        return;
      }
      const card = e.target.closest(".card");
      if (card && card.dataset.key) openDetail(card.dataset.key);
    };
    $("#repo-list").addEventListener("click", onListClick);
    $("#pinned-list").addEventListener("click", onListClick);
    const onListKey = (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest(".card");
      if (!card || e.target.closest("[data-pin]")) return;
      e.preventDefault();
      openDetail(card.dataset.key);
    };
    $("#repo-list").addEventListener("keydown", onListKey);
    $("#pinned-list").addEventListener("keydown", onListKey);

    // 다이얼로그 닫기 (배경 클릭 / ESC)
    ["#detail-dialog", "#settings-dialog"].forEach((sel) => {
      const dialog = $(sel);
      dialog.addEventListener("click", (e) => {
        if (e.target === dialog) {
          if (sel === "#detail-dialog") closeDetail();
          else closeSettings();
        }
      });
      dialog.addEventListener("cancel", () => {
        document.body.classList.remove("no-scroll");
        if (sel === "#detail-dialog") state.detailKey = null;
        else resetAccountForm();
      });
      dialog.addEventListener("close", () => {
        if (!document.querySelector("dialog[open]")) {
          document.body.classList.remove("no-scroll");
        }
        if (sel === "#detail-dialog") {
          state.detailKey = null;
          renderList();
        }
      });
    });

    // 설정 탭
    $$(".tab").forEach((tab) => {
      tab.addEventListener("click", () => selectTab(tab.dataset.tab));
    });
    $("[data-close-settings]").addEventListener("click", closeSettings);

    // 계정
    $("#account-form").addEventListener("submit", handleAccountSubmit);
    $("#account-reset").addEventListener("click", resetAccountForm);
    $("#btn-toggle-token").addEventListener("click", () => {
      const input = $("#account-token");
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      $("#btn-toggle-token").textContent = show ? "숨기기" : "보기";
    });
    $("#account-list").addEventListener("click", (e) => {
      const edit = e.target.closest("[data-edit-account]");
      if (edit) { editAccount(edit.dataset.editAccount); return; }
      const del = e.target.closest("[data-del-account]");
      if (del) deleteAccount(del.dataset.delAccount);
    });

    // 시트
    $("#btn-copy-code").addEventListener("click", copyCodeGs);
    $("#sheet-test").addEventListener("click", handleSheetTest);
    $("#sheet-form").addEventListener("submit", handleSheetSave);
    $("#sheet-disconnect").addEventListener("click", handleSheetDisconnect);
    $("#btn-sync-now").addEventListener("click", syncNow);

    // 동기화 모드 · Gist
    $$("[data-sync-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.syncView = btn.dataset.syncMode;
        renderSyncView();
      });
    });
    $("#gist-account").addEventListener("change", handleGistAccountChange);
    $("#gist-auto").addEventListener("change", handleGistAutoChange);
    $("#gist-connect").addEventListener("click", handleGistConnect);
    $("#gist-sync-now").addEventListener("click", handleGistSyncNow);
    $("#gist-disconnect").addEventListener("click", handleGistDisconnect);
    $("#btn-quick-gist").addEventListener("click", async () => {
      state.prefs.gistAuto = true;
      state.sheet.error = "";
      persistPrefs();
      state.syncView = "gist";
      renderSyncStatus();
      await maybeAutoGist();
    });

    // 데이터
    $("#btn-export").addEventListener("click", exportData);
    $("#import-file").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      importData(file);
      e.target.value = "";
    });
    $("#btn-reset").addEventListener("click", resetLocal);

    // 테마
    $$("[data-theme-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.prefs.theme = btn.dataset.themeOpt;
        persistPrefs();
        applyTheme();
      });
    });

    // 온라인 복귀 시 밀린 메모 전송
    window.addEventListener("online", () => {
      if (activeMode() === "sheets") pushDirty({ quiet: true });
      else if (activeMode() === "gist") gistSync({ quiet: true });
      renderSyncStatus();
    });

    // 다른 탭에서 바뀐 메모 반영
    window.addEventListener("storage", (e) => {
      if (e.key === LS.notes) {
        state.notes = readJSON(LS.notes, {});
        renderList();
      }
    });
  }

  /* ---------------------------------------------------------
     Boot
     --------------------------------------------------------- */
  async function boot() {
    loadState();
    applyTheme();
    bindEvents();
    render();

    if (state.accounts.length) {
      // 캐시를 먼저 그리고 네트워크 갱신
      if (activeMode() === "sheets") {
        await pullFromSheet({ quiet: true });
      } else if (activeMode() === "gist") {
        await gistSync({ quiet: true });
      } else {
        // 토큰만 있으면 비공개 Gist를 자동으로 찾거나 만들어 동기화한다.
        maybeAutoGist();
      }
      refreshAll();
      if (activeMode() === "sheets") pushDirty({ quiet: true });
    } else {
      state.loading = false;
      render();
    }

    // 서비스 워커
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("sw.js").catch((err) => {
          console.warn("서비스 워커 등록 실패", err);
        });
      });
    }
    // 주기적 재확인 (다른 기기에서 바꾼 내용)
    setInterval(() => {
      if (document.hidden || state.syncing) return;
      const mode = activeMode();
      if (mode === "sheets") {
        pullFromSheet({ quiet: true });
        pushDirty({ quiet: true });
      } else if (mode === "gist") {
        gistSync({ quiet: true });
      } else if (!state.sheet.error) {
        maybeAutoGist();
      }
    }, 120000);
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
