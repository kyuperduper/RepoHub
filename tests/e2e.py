#!/usr/bin/env python3
"""RepoHub E2E 테스트 (Playwright, Python)

- 정적 서버(RepoHub/)와 Apps Script 모크 서버를 띄운다.
- GitHub GraphQL은 Playwright route로 가로채 2개 계정의 응답을 돌려준다.
- 계정 2개 추가 → 통합 목록/필터/검색 → 핀·상태·메모 저장 → 시트 연결
  → 재로드 후 시트 동기화 → 모바일/데스크톱 스크린샷 → 콘솔 오류 0 확인.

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

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
}

CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type, accept",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
}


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
    console_errors: list[str] = []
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

            def new_context(viewport, mobile=False):
                ctx = browser.new_context(
                    viewport=viewport,
                    device_scale_factor=2,
                    is_mobile=mobile,
                    has_touch=mobile,
                    locale="ko-KR",
                    timezone_id="Asia/Seoul",
                )
                ctx.route("https://api.github.com/graphql", graphql_handler)
                ctx.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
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
            page.wait_for_timeout(1100)
            check("이 브라우저에만 저장됨" in page.locator("#detail-save-state").inner_text(),
                  "시트 연결 전: 로컬 저장 표시")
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
        print("페이지 오류:", len(page_errors))
        for err in page_errors[:10]:
            print("  -", err)
        check(len(console_errors) == 0, "콘솔 오류 0")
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
