#!/usr/bin/env python3
"""RepoHub E2E 테스트 (Playwright, Python)

- 정적 서버(RepoHub/)·Apps Script 모크·GitHub Gist 모크를 띄운다.
- GitHub GraphQL/Gist API는 Playwright route로 가로채 2개 계정의 응답을 돌려준다.
- 계정 2개 추가 → Gist 자동 생성 → 통합 목록/필터/검색 → 핀·상태·메모 저장(Gist)
  → 시트 모드 전환·연결 → 재로드 후 병합 → 모바일/데스크톱 스크린샷
  → 기존 Gist 탐색·병합·PATCH, gist 권한 부족 안내 → 콘솔 오류 0 확인.

실행:
  LD_LIBRARY_PATH=/workspace/.chromedeps/root/usr/lib/x86_64-linux-gnu python3 tests/e2e.py
"""
from __future__ import annotations

import json
import re
import sys
import threading
import traceback
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mock_gist  # noqa: E402
import mock_sheet  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tests" / "screenshots"
SHOTS.mkdir(parents=True, exist_ok=True)

NOW = datetime.now(timezone.utc)


def iso(days=0, hours=0, minutes=0) -> str:
    return (NOW - timedelta(days=days, hours=hours, minutes=minutes)).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------- mock GitHub
def make_node(login, name, *, private=False, desc=None, lang=("JavaScript", "#f1e05a"),
              pushed=None, ci=None, issues=0, prs=0, stars=0, fork=False, archived=False,
              msg="feat: 작업 내용 정리", oid=None):
    return {
        "name": name,
        "nameWithOwner": f"{login}/{name}",
        "url": f"https://github.com/{login}/{name}",
        "description": desc,
        "isPrivate": private,
        "isFork": fork,
        "isArchived": archived,
        "stargazerCount": stars,
        "pushedAt": pushed or iso(hours=1),
        "primaryLanguage": {"name": lang[0], "color": lang[1]} if lang else None,
        "issues": {"totalCount": issues},
        "pullRequests": {"totalCount": prs},
        "defaultBranchRef": {
            "name": "main",
            "target": {
                "oid": oid or f"{name}abcdef0123456789abcdef0123456789abcdef"[:40],
                "committedDate": pushed or iso(hours=1),
                "messageHeadline": msg,
                "statusCheckRollup": {"state": ci} if ci else None,
            },
        },
    }


ACCOUNTS = {
    "github_pat_mockA1234": {
        "viewer": {"login": "gyudong-dev", "name": "이규동", "avatarUrl": ""},
        "repos": [
            make_node("gyudong-dev", "repohub", private=True, desc="멀티 GitHub 계정 저장소 대시보드 PWA",
                      lang=("JavaScript", "#f1e05a"), pushed=iso(minutes=25), ci="SUCCESS",
                      issues=2, prs=1, stars=3, msg="feat: 시트 동기화 병합 로직 추가"),
            make_node("gyudong-dev", "lily-talkkee", desc="AI 비서 앱", lang=("Dart", "#00B4AB"),
                      pushed=iso(hours=5), issues=1, msg="fix: 실기 렌더링 떨림 제거"),
            make_node("gyudong-dev", "bible-calendar", desc="365일 말씀 일력 생성기", lang=("Python", "#3572A5"),
                      pushed=iso(days=2), ci="FAILURE", issues=4, msg="chore: PDF 렌더 파이프라인 정리"),
        ],
    },
    "github_pat_mockB5678": {
        "viewer": {"login": "kyuper-duper", "name": "이규동 (회사)", "avatarUrl": ""},
        "repos": [
            make_node("kyuper-duper", "big5-uk", private=True, desc="big5.uk 데일리 루틴 사이트",
                      lang=("TypeScript", "#3178c6"), pushed=iso(hours=2), ci="PENDING",
                      issues=0, prs=2, stars=1, msg="feat: 루틴 카드 애니메이션"),
            make_node("kyuper-duper", "allbible-app", desc="성경 앱 allbible.app", lang=("Swift", "#F05138"),
                      pushed=iso(days=1), issues=1, msg="release: 1.2.0 준비"),
        ],
    },
    # gist 권한이 없는 토큰(403) — 저장소 조회는 정상
    "github_pat_nogist9999": {
        "viewer": {"login": "no-gist-user", "name": "권한 없는 계정", "avatarUrl": ""},
        "repos": [
            make_node("no-gist-user", "scratch", desc="권한 테스트 저장소", lang=("JavaScript", "#f1e05a"),
                      pushed=iso(hours=3), msg="chore: 권한 테스트"),
        ],
    },
}

CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type, accept, x-github-api-version",
    "Access-Control-Allow-Methods": "POST, GET, PATCH, OPTIONS",
}


def gist_handler(route):
    """api.github.com/gists* — mock_gist 모듈로 응답한다."""
    request = route.request
    if request.method == "OPTIONS":
        route.fulfill(status=204, headers=CORS)
        return
    parsed = urlparse(request.url)
    token = re.sub(r"^(bearer|token)\s+", "", request.headers.get("authorization", ""), flags=re.I).strip()
    body = None
    if request.post_data:
        try:
            body = json.loads(request.post_data)
        except json.JSONDecodeError:
            body = None
    status, payload = mock_gist.handle(
        request.method, parsed.path, parse_qs(parsed.query), token, body
    )
    route.fulfill(
        status=status,
        headers={**CORS, "Content-Type": "application/json"},
        body=json.dumps(payload),
    )


def graphql_handler(route):
    request = route.request
    if request.method == "OPTIONS":
        route.fulfill(status=204, headers=CORS)
        return
    auth = request.headers.get("authorization", "")
    token = re.sub(r"^(bearer|token)\s+", "", auth, flags=re.I).strip()
    account = ACCOUNTS.get(token)
    if not account:
        route.fulfill(status=401, headers={**CORS, "Content-Type": "application/json"},
                      body=json.dumps({"message": "Bad credentials"}))
        return
    body = json.loads(request.post_data or "{}")
    query = body.get("query", "")
    if "repositories(" in query:
        viewer = account["viewer"]
        payload = {
            "data": {
                "viewer": {
                    **viewer,
                    "repositories": {
                        "totalCount": len(account["repos"]),
                        "pageInfo": {"hasNextPage": False, "endCursor": None},
                        "nodes": account["repos"],
                    },
                },
                "rateLimit": {"limit": 5000, "cost": 1, "remaining": 4997, "resetAt": iso(minutes=-30)},
            }
        }
    else:
        payload = {"data": {"viewer": account["viewer"]}}
    route.fulfill(status=200, headers={**CORS, "Content-Type": "application/json"},
                  body=json.dumps(payload))


# ---------------------------------------------------------------- static server
class StaticHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def start_static():
    handler = lambda *a, **kw: StaticHandler(*a, directory=str(ROOT), **kw)  # noqa: E731
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def main() -> int:
    static_server, base = start_static()
    sheet_server, sheet_url = mock_sheet.start()
    mock_gist.reset()
    console_errors: list[str] = []
    expected_console: list[str] = []
    page_errors: list[str] = []
    failures: list[str] = []

    def check(condition: bool, message: str):
        if condition:
            print(f"  ✓ {message}")
        else:
            print(f"  ✗ {message}")
            failures.append(message)

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--no-sandbox"])

            def new_context(viewport, mobile=False, allow_console=()):
                ctx = browser.new_context(
                    viewport=viewport,
                    device_scale_factor=2,
                    is_mobile=mobile,
                    has_touch=mobile,
                    locale="ko-KR",
                    timezone_id="Asia/Seoul",
                )
                ctx.route("https://api.github.com/graphql", graphql_handler)
                ctx.route(re.compile(r"^https://api\.github\.com/gists(?:[/?].*)?$"), gist_handler)

                def on_console(msg, allow=tuple(allow_console)):
                    if msg.type != "error":
                        return
                    # 의도한 권한(403) 테스트의 네트워크 로그만 따로 센다.
                    if any(token in msg.text for token in allow):
                        expected_console.append(msg.text)
                        return
                    console_errors.append(msg.text)

                ctx.on("console", on_console)
                ctx.on("pageerror", lambda err: page_errors.append(str(err)))
                return ctx

            # ------------------------------------------------ 데스크톱 흐름
            ctx = new_context({"width": 1280, "height": 800})
            page = ctx.new_page()
            page.goto(base + "/", wait_until="load")
            expect(page.locator("#onboarding")).to_be_visible()
            check(True, "첫 방문 온보딩 표시")
            page.screenshot(path=str(SHOTS / "desktop-onboarding.png"))

            page.click("#btn-onboarding-add")
            expect(page.locator("#settings-dialog")).to_be_visible()

            def add_account(alias: str, token: str):
                page.fill("#account-alias", alias)
                page.fill("#account-token", token)
                page.click("#account-save")
                expect(page.locator("#account-form-status")).to_contain_text("연결 완료")

            add_account("개인", "github_pat_mockA1234")
            add_account("회사", "github_pat_mockB5678")
            expect(page.locator(".account-row")).to_have_count(2)
            check(True, "GitHub 계정 2개 추가·연결")

            # ------------------------------------------------ Gist 자동 생성
            for _ in range(30):
                if mock_gist.GISTS:
                    break
                page.wait_for_timeout(150)
            created_id = next(iter(mock_gist.GISTS), None)
            check(len(mock_gist.GISTS) == 1, f"토큰만으로 비공개 Gist 자동 생성 ({len(mock_gist.GISTS)}개)")
            if created_id:
                created = mock_gist.GISTS[created_id]
                check(created["public"] is False, "Gist는 public=false(Secret)")
                check(created["description"] == "RepoHub Sync DB", "Gist 설명 “RepoHub Sync DB”")
                check(mock_gist.DB_FILE in created["files"], "Gist에 repohub-db.json 파일")
                token_used = next((c["token"] for c in mock_gist.CALLS if c["path"] == "/gists"), "")
                check(token_used == "github_pat_mockA1234", "기본값: 첫 번째 계정 토큰으로 동기화")
                stored = page.evaluate("JSON.parse(localStorage.getItem('repohub.sheet.v1') || '{}').gistId || ''")
                check(stored == created_id, "localStorage에 gistId 저장")
                check("GitHub Gist" in page.locator("#sync-status").inner_text(), "푸터에 Gist 동기화 상태 표시")
                check("GitHub 비공개 Gist에 연결됨" in page.locator("#gist-state").inner_text(),
                      "설정에 Gist 연결 상태 표시")

            page.click("[data-close-settings]")
            expect(page.locator("#repo-list .card")).to_have_count(5, timeout=8000)
            check(True, "통합 저장소 5개 수집")

            chips = page.locator(".chip")
            expect(chips).to_have_count(3)
            check("전체" in chips.nth(0).inner_text() and "5" in chips.nth(0).inner_text(), "전체 칩 5개")
            check("개인" in chips.nth(1).inner_text() and "3" in chips.nth(1).inner_text(), "개인 칩 3개")
            check("회사" in chips.nth(2).inner_text() and "2" in chips.nth(2).inner_text(), "회사 칩 2개")

            badges = page.locator("#repo-list .owner-badge").all_inner_texts()
            check(set(b.strip() for b in badges) == {"개인", "회사"}, "카드마다 소유 계정 배지 표시")

            # 계정 필터
            page.locator(".chip", has_text="회사").click()
            expect(page.locator("#repo-list .card")).to_have_count(2)
            check(True, "계정 필터(회사) → 2개")
            page.locator(".chip", has_text="전체").click()
            expect(page.locator("#repo-list .card")).to_have_count(5)

            # 검색
            page.fill("#search", "일력")
            expect(page.locator("#repo-list .card")).to_have_count(1)
            check(True, "검색(일력) → 1개")
            page.click("#search-clear")
            expect(page.locator("#repo-list .card")).to_have_count(5)

            # 정렬
            page.select_option("#sort", "name")
            first_names = page.locator("#repo-list .card h3").all_inner_texts()
            expected_names = sorted(first_names, key=lambda s: s.lower())
            print("    정렬 결과:", first_names)
            check(first_names == expected_names, "이름순 정렬")
            page.select_option("#sort", "pushed")

            # 상세: 상태·핀·메모 (시트 연결 전 → 로컬)
            page.locator('.card[data-key="gyudong-dev/repohub"]').click()
            expect(page.locator("#detail-dialog")).to_be_visible()
            page.click('.status-opt[data-status="doing"]')
            page.check("#detail-pin")
            note_text = "PWA 배포 준비 — GitHub Pages 루트에 올리고 시트 DB 연결 확인"
            page.fill("#note-input", note_text)
            page.wait_for_timeout(1600)
            save_text = page.locator("#detail-save-state").inner_text()
            check("Gist에 저장됨" in save_text or "Gist 저장됨" in save_text,
                  f"Gist 자동 동기화: 상세 저장 상태 “{save_text}”")
            gist_notes = mock_gist.stored_notes(created_id) if created_id else []
            gist_entry = next((n for n in gist_notes if n.get("repoKey") == "gyudong-dev/repohub"), None)
            check(bool(gist_entry), "Gist에 repohub 메모 저장됨")
            if gist_entry:
                check(gist_entry.get("status") == "doing", "Gist status=doing")
                check(gist_entry.get("pinned") is True, "Gist pinned=true")
                check(note_text in (gist_entry.get("note") or ""), "Gist 메모 일치")
            page.click("[data-close-detail]")

            pinned_card = page.locator('#pinned-list .card[data-key="gyudong-dev/repohub"]')
            expect(pinned_card).to_be_visible()
            check(True, "핀 고정 → 상단 섹션으로 이동")
            check("진행 중" in pinned_card.inner_text(), "카드에 상태 배지 표시")
            check("PWA 배포 준비" in pinned_card.inner_text(), "카드에 메모 미리보기 표시")

            # 상세 재확인 (로컬 유지)
            pinned_card.click()
            check(page.input_value("#note-input") == note_text, "상세 재열기: 메모 유지")
            page.click("[data-close-detail]")

            # ------------------------------------------------ 시트 연결
            page.click("#btn-settings")
            page.click('button[data-tab="sheet"]')
            page.click('[data-sync-mode="sheets"]')
            expect(page.locator("#sheet-url")).to_be_visible()
            check(page.locator("#gist-form").is_hidden(), "모드 전환: Gist 설정 숨김")
            page.fill("#sheet-url", sheet_url)
            page.click("#sheet-test")
            expect(page.locator("#sheet-form-status")).to_contain_text("연결 성공", timeout=8000)
            check(True, "Apps Script 모크 연결 테스트 성공")
            page.click("#sheet-save")
            expect(page.locator("#sheet-form-status")).to_contain_text("연결 완료", timeout=8000)
            page.wait_for_timeout(600)

            stored = mock_sheet.STORE.get("gyudong-dev/repohub")
            check(bool(stored), "시트에 repohub 항목 저장됨")
            if stored:
                check(stored["status"] == "doing", "시트 저장 status=doing")
                check(stored["pinned"] is True, "시트 저장 pinned=true")
                check(note_text in stored["note"], "시트 저장 메모 일치")
            check(len(mock_sheet.STORE) >= 1, f"시트 항목 수 {len(mock_sheet.STORE)}")

            page.screenshot(path=str(SHOTS / "desktop-settings-sheet.png"), full_page=False)
            page.click("[data-close-settings]")

            # ------------------------------------------------ 재로드 → 시트에서 병합
            page.reload(wait_until="load")
            expect(page.locator("#repo-list .card, #pinned-list .card")).to_have_count(5, timeout=8000)
            page.locator('#pinned-list .card[data-key="gyudong-dev/repohub"]').click()
            expect(page.locator("#detail-dialog")).to_be_visible()
            page.wait_for_timeout(400)
            check(page.input_value("#note-input") == note_text, "재로드 후 메모 유지")
            check(page.is_checked("#detail-pin"), "재로드 후 핀 유지")
            check("is-on" in (page.locator('.status-opt[data-status="doing"]').get_attribute("class") or ""),
                  "재로드 후 상태 유지")
            check("시트에 저장됨" in page.locator("#detail-save-state").inner_text(),
                  "시트 동기화 상태 표시")
            page.click("[data-close-detail]")

            # 로컬 메모를 지워도 시트에서 복구되는지 (읽기 경로 검증)
            page.evaluate("localStorage.removeItem('repohub.notes.v1')")
            page.reload(wait_until="load")
            expect(page.locator("#pinned-list .card")).to_have_count(1, timeout=8000)
            page.locator('#pinned-list .card[data-key="gyudong-dev/repohub"]').click()
            page.wait_for_timeout(500)
            check(page.input_value("#note-input") == note_text, "로컬 삭제 후 시트에서 메모 복구")
            page.screenshot(path=str(SHOTS / "desktop-detail.png"))
            page.click("[data-close-detail]")

            # 데스크톱 메인 스크린샷 (라이트 · 다크)
            page.screenshot(path=str(SHOTS / "desktop-main.png"), full_page=True)
            page.emulate_media(color_scheme="dark")
            page.wait_for_timeout(350)
            page.screenshot(path=str(SHOTS / "desktop-main-dark.png"), full_page=True)
            page.emulate_media(color_scheme="light")

            # storage_state로 모바일 컨텍스트에 계정·메모 이전
            storage = ctx.storage_state()
            ctx.close()

            # ------------------------------------------------ 모바일 (390x844)
            mctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=3,
                is_mobile=True,
                has_touch=True,
                locale="ko-KR",
                timezone_id="Asia/Seoul",
                storage_state=storage,
            )
            mctx.route("https://api.github.com/graphql", graphql_handler)
            mctx.route(re.compile(r"^https://api\.github\.com/gists(?:[/?].*)?$"), gist_handler)
            mctx.on("console", lambda msg: console_errors.append(f"[mobile] {msg.text}") if msg.type == "error" else None)
            mctx.on("pageerror", lambda err: page_errors.append(f"[mobile] {err}"))
            mp = mctx.new_page()
            mp.goto(base + "/", wait_until="load")
            expect(mp.locator("#repo-list .card, #pinned-list .card")).to_have_count(5, timeout=8000)

            # 모바일 레이아웃: 1열인지 확인
            cards = mp.locator("#repo-list .card")
            box1 = cards.nth(0).bounding_box()
            box2 = cards.nth(1).bounding_box()
            print("    모바일 카드 위치:", box1, box2)
            check(bool(box1 and box2 and abs(box1["x"] - box2["x"]) < 2 and box2["y"] > box1["y"]),
                  "모바일 390px: 카드 1열 배치")
            mp.screenshot(path=str(SHOTS / "mobile-main.png"), full_page=True)

            mp.locator('#pinned-list .card[data-key="gyudong-dev/repohub"]').click()
            expect(mp.locator("#detail-dialog")).to_be_visible()
            mp.wait_for_timeout(350)
            mp.screenshot(path=str(SHOTS / "mobile-detail.png"))
            mp.click("[data-close-detail]")

            # 모바일 필터·검색 동작
            mp.locator(".chip", has_text="회사").click()
            expect(mp.locator("#repo-list .card")).to_have_count(2)
            check(True, "모바일 계정 필터 동작")
            mp.locator(".chip", has_text="전체").click()

            mctx.close()

            # ------------------------------------------------ Gist: 기존 Gist 자동 탐색·병합·수정
            mock_gist.reset()
            mock_gist.seed(
                [
                    {
                        "repoKey": "gyudong-dev/lily-talkkee",
                        "status": "review",
                        "pinned": True,
                        "note": "기존 Gist에서 온 메모",
                        "updatedAt": "2026-12-01T00:00:00.000Z",
                    }
                ],
                gist_id="gistexisting01",
            )
            mock_gist.seed([], gist_id="gistdecoy01", description="메모장", with_db=False,
                           extra_files={"todo.md": "- 장보기"})
            # 공개(Public) RepoHub Gist는 노출 위험이 있어 쓰지 않아야 한다.
            mock_gist.seed(
                [{
                    "repoKey": "gyudong-dev/repohub",
                    "status": "todo",
                    "pinned": False,
                    "note": "공개 Gist 메모",
                    "updatedAt": "2026-12-01T00:00:00.000Z",
                }],
                gist_id="gistpublic01",
                public=True,
            )

            gctx = new_context({"width": 1280, "height": 800})
            gp = gctx.new_page()
            gp.goto(base + "/", wait_until="load")
            gp.click("#btn-onboarding-add")
            gp.fill("#account-alias", "개인")
            gp.fill("#account-token", "github_pat_mockA1234")
            gp.click("#account-save")
            expect(gp.locator("#repo-list .card, #pinned-list .card")).to_have_count(3, timeout=8000)
            gp.click("[data-close-settings]")
            for _ in range(30):
                if gp.evaluate("JSON.parse(localStorage.getItem('repohub.sheet.v1') || '{}').gistId || ''"):
                    break
                gp.wait_for_timeout(150)
            check(gp.evaluate("JSON.parse(localStorage.getItem('repohub.sheet.v1')).gistId") == "gistexisting01",
                  "기존 RepoHub Gist를 자동 탐색(새로 만들지 않음)")
            check(len(mock_gist.GISTS) == 3, f"다른 Gist는 건드리지 않음 ({len(mock_gist.GISTS)}개 유지)")
            expect(gp.locator("#pinned-list .card")).to_have_count(1, timeout=6000)
            pinned_text = gp.locator("#pinned-list .card").inner_text()
            check("기존 Gist에서 온 메모" in pinned_text and "리뷰 필요" in pinned_text,
                  "기존 Gist 메모·상태를 로컬로 병합")
            check("공개 Gist 메모" not in gp.locator("main").inner_text(), "공개 Gist의 메모는 가져오지 않음")

            # 수정 → PATCH로 Gist 갱신
            gp.locator('#pinned-list .card[data-key="gyudong-dev/lily-talkkee"]').click()
            expect(gp.locator("#detail-dialog")).to_be_visible()
            gp.fill("#note-input", "Gist 병합 후 수정한 메모")
            gp.wait_for_timeout(1600)
            check("Gist에 저장됨" in gp.locator("#detail-save-state").inner_text(), "수정 후 Gist 저장 표시")
            gp.click("[data-close-detail]")
            notes_now = mock_gist.stored_notes("gistexisting01")
            entry = next((n for n in notes_now if n.get("repoKey") == "gyudong-dev/lily-talkkee"), None)
            check(bool(entry) and entry.get("note") == "Gist 병합 후 수정한 메모", "PATCH로 Gist 메모 갱신")
            check(any(c["method"] == "PATCH" for c in mock_gist.CALLS), "PATCH /gists/{id} 호출")

            # 로컬 삭제 → Gist에서 복구
            gp.evaluate("localStorage.removeItem('repohub.notes.v1')")
            gp.reload(wait_until="load")
            expect(gp.locator("#repo-list .card, #pinned-list .card")).to_have_count(3, timeout=8000)
            expect(gp.locator("#pinned-list .card")).to_have_count(1, timeout=8000)
            gp.locator('#pinned-list .card[data-key="gyudong-dev/lily-talkkee"]').click()
            gp.wait_for_timeout(500)
            check(gp.input_value("#note-input") == "Gist 병합 후 수정한 메모", "로컬 삭제 후 Gist에서 복구")
            gp.click("[data-close-detail]")

            # 설정 화면: Gist 연결 카드·계정 선택·모드 전환
            gp.click("#btn-open-settings")
            gp.wait_for_timeout(400)
            check("GitHub 비공개 Gist에 연결됨" in gp.locator("#gist-state").inner_text(), "설정: Gist 연결 카드")
            check(gp.locator("#gist-link a").count() == 1, "설정: Gist 열기 링크")
            account_options = gp.locator("#gist-account option").all_inner_texts()
            check(bool(account_options) and "개인" in account_options[0], "설정: 동기화 계정 선택(기본 첫 계정)")
            gp.screenshot(path=str(SHOTS / "desktop-settings-gist.png"))
            gp.click('[data-sync-mode="sheets"]')
            expect(gp.locator("#sheet-form")).to_be_visible()
            check(gp.locator("#gist-form").is_hidden(), "설정: Sheets 모드로 전환")
            gp.click('[data-sync-mode="gist"]')
            expect(gp.locator("#gist-form")).to_be_visible()
            gp.click("[data-close-settings]")

            # 공개 Gist만 있을 때 → Secret Gist를 새로 만들고 경고
            mock_gist.reset()
            mock_gist.seed(
                [{
                    "repoKey": "gyudong-dev/repohub",
                    "status": "todo",
                    "pinned": False,
                    "note": "공개 Gist 메모",
                    "updatedAt": "2026-12-01T00:00:00.000Z",
                }],
                gist_id="gistpubliconly01",
                public=True,
            )
            gp.evaluate("localStorage.removeItem('repohub.sheet.v1')")
            gp.reload(wait_until="load")
            expect(gp.locator("#repo-list .card, #pinned-list .card")).to_have_count(3, timeout=8000)
            new_id = ""
            for _ in range(30):
                new_id = gp.evaluate("JSON.parse(localStorage.getItem('repohub.sheet.v1') || '{}').gistId || ''")
                if new_id and new_id != "gistpubliconly01":
                    break
                gp.wait_for_timeout(150)
            check(bool(new_id) and new_id != "gistpubliconly01" and len(mock_gist.GISTS) == 2,
                  "공개 Gist는 건너뛰고 새 Secret Gist 생성")
            check(mock_gist.GISTS.get(new_id, {}).get("public") is False, "새로 만든 Gist는 public=false")
            warning = gp.evaluate("JSON.parse(localStorage.getItem('repohub.sheet.v1') || '{}').warning || ''")
            check("공개 Gist" in warning and "건너뛰고" in warning, "공개 Gist 건너뜀 경고 저장")
            gp.click("#btn-open-settings")
            gp.wait_for_timeout(400)
            check("비공개 Gist를 새로 만들었습니다" in gp.locator("#gist-state").inner_text(),
                  "설정에 공개 Gist 경고 표시")
            gp.screenshot(path=str(SHOTS / "desktop-settings-gist-public-warning.png"))
            gp.click("[data-close-settings]")
            gctx.close()

            # ------------------------------------------------ Gist: gist 권한 부족 안내
            mock_gist.reset()
            nctx = new_context({"width": 1280, "height": 800}, allow_console=("status of 403",))
            np_ = nctx.new_page()
            np_.goto(base + "/", wait_until="load")
            np_.click("#btn-onboarding-add")
            np_.fill("#account-alias", "권한없음")
            np_.fill("#account-token", "github_pat_nogist9999")
            np_.click("#account-save")
            expect(np_.locator("#repo-list .card")).to_have_count(1, timeout=8000)
            for _ in range(30):
                if "gist 권한" in np_.locator("#sync-status").inner_text():
                    break
                np_.wait_for_timeout(150)
            status_text = np_.locator("#sync-status").inner_text()
            check("GitHub 토큰에 gist 권한을 추가하거나 Google 시트 모드를 사용하세요" in status_text,
                  "gist 권한 부족 → 한국어 안내 표시")
            check(len(mock_gist.GISTS) == 0, "gist 권한 부족 → Gist를 만들지 않음")
            check(any(c["method"] == "GET" and c["path"] == "/gists" for c in mock_gist.CALLS),
                  "목록 조회 응답으로 권한 부족 감지")
            np_.click("[data-close-settings]")
            check(np_.locator("#btn-quick-gist").is_visible(), "푸터에 Gist 동기화 재시도 버튼")

            np_.locator('.card[data-key="no-gist-user/scratch"]').click()
            np_.locator('.status-opt[data-status="todo"]').click()
            np_.fill("#note-input", "권한 없어도 로컬에 저장")
            np_.wait_for_timeout(1200)
            check("이 브라우저에만 저장됨" in np_.locator("#detail-save-state").inner_text(),
                  "gist 권한 부족 → 로컬 저장 유지")
            np_.click("[data-close-detail]")
            check("권한 없어도 로컬에 저장" in np_.evaluate("localStorage.getItem('repohub.notes.v1') || ''"),
                  "gist 권한 부족 → localStorage에 메모 보존")
            np_.click("#btn-open-settings")
            np_.wait_for_timeout(400)
            check("gist 권한" in np_.locator("#gist-form-status").inner_text(), "설정 화면에 권한 안내")
            np_.screenshot(path=str(SHOTS / "desktop-settings-gist-error.png"))
            np_.click("[data-close-settings]")
            nctx.close()

            # ------------------------------------------------ 기존(1.0) 시트 설정 호환
            mock_gist.reset()
            lctx = new_context({"width": 1280, "height": 800})
            lp = lctx.new_page()
            lp.goto(base + "/", wait_until="load")
            legacy = {
                "accounts": [{
                    "id": "legacy1", "alias": "개인", "token": "github_pat_mockA1234",
                    "login": "gyudong-dev", "name": "이규동", "avatarUrl": "",
                    "color": "#6366f1", "addedAt": "2026-12-01T00:00:00.000Z", "lastError": "",
                }],
                "sheet": {
                    "url": sheet_url,
                    "connectedAt": "2026-12-01T00:00:00.000Z",
                    "lastSyncAt": "2026-12-01T00:00:00.000Z",
                },
            }
            lp.evaluate(
                "(d) => { localStorage.setItem('repohub.accounts.v1', JSON.stringify(d.accounts));"
                " localStorage.setItem('repohub.sheet.v1', JSON.stringify(d.sheet)); }",
                legacy,
            )
            lp.reload(wait_until="load")
            expect(lp.locator("#repo-list .card, #pinned-list .card")).to_have_count(3, timeout=8000)
            lp.wait_for_timeout(700)
            check(len(mock_gist.GISTS) == 0, "시트 URL이 있으면 Gist로 전환하지 않음")
            check("Google 시트" in lp.locator("#sync-status").inner_text(), "기존 시트 설정(모드 미지정)을 그대로 사용")
            check(lp.locator("#btn-quick-gist").is_hidden(), "시트 모드에서는 Gist 켜기 버튼 숨김")
            lctx.close()

            # ------------------------------------------------ PWA 자산 확인
            request_ctx = browser.new_context()
            rpage = request_ctx.new_page()
            manifest = rpage.request.get(base + "/manifest.webmanifest")
            sw = rpage.request.get(base + "/sw.js")
            icon = rpage.request.get(base + "/icons/icon-512.png")
            codegs = rpage.request.get(base + "/apps-script/Code.gs")
            check(manifest.ok and "standalone" in manifest.text(), "manifest.webmanifest 제공")
            check(sw.ok and "CACHE_NAME" in sw.text(), "sw.js 제공")
            check(icon.ok and icon.headers.get("content-type", "").startswith("image/png"), "512 아이콘 제공")
            check(codegs.ok and "function doPost" in codegs.text(), "apps-script/Code.gs 제공")
            request_ctx.close()
            browser.close()

        # ------------------------------------------------ 결과
        print("\n콘솔 오류:", len(console_errors))
        for err in console_errors[:10]:
            print("  -", err)
        print("예상된 네트워크 로그(권한 테스트 403):", len(expected_console))
        print("페이지 오류:", len(page_errors))
        for err in page_errors[:10]:
            print("  -", err)
        check(len(console_errors) == 0, "콘솔 오류 0")
        check(len(expected_console) == 1, "의도된 gist 403은 1건만 발생")
        check(len(page_errors) == 0, "페이지 예외 0")

        print("\n스크린샷:")
        for shot in sorted(SHOTS.glob("*.png")):
            print("  -", shot.relative_to(ROOT))

        if failures:
            print(f"\n실패 {len(failures)}건:")
            for f in failures:
                print("  ✗", f)
            return 1
        print("\n모든 검증 통과 ✅")
        return 0

    except Exception:
        traceback.print_exc()
        return 2
    finally:
        static_server.shutdown()
        sheet_server.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
