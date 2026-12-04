# 🗂️ RepoHub — 멀티 GitHub 대시보드 + Gist / Sheets DB

**여러 GitHub 계정**의 저장소·최신 커밋·CI 상태·이슈/PR을 한 화면에서 보고,
**핀 고정 · 진행 상태 · 메모**를 **GitHub 비공개(Secret) Gist**(토큰만 있으면 자동) 또는
**Google Sheets**에 동기화하는 정적 PWA입니다. 빌드 도구도, 서버도, 유료 백엔드도 필요 없습니다.

![데스크톱 라이트](tests/screenshots/desktop-main.png)

| 모바일 (390px) | 다크 모드 |
| --- | --- |
| ![모바일](tests/screenshots/mobile-main.png) | ![다크](tests/screenshots/desktop-main-dark.png) |

| 저장소 상세 · 메모 편집 | GitHub Gist 동기화 | Google Sheets 연결 |
| --- | --- | --- |
| ![상세](tests/screenshots/desktop-detail.png) | ![Gist 설정](tests/screenshots/desktop-settings-gist.png) | ![시트 설정](tests/screenshots/desktop-settings-sheet.png) |

---

## ✨ 기능

### 멀티 GitHub 계정
- 설정 화면에서 계정을 **몇 개든 추가·수정·삭제** (별칭 + Personal Access Token).
- 토큰은 **이 브라우저의 `localStorage`에만** 저장되고 Google 시트로 전송되지 않습니다.
- 등록된 모든 계정에 **GitHub GraphQL API를 병렬 호출**해 한 번에 수집:
  - Public + Private 저장소 (조직·협업 저장소 포함, 계정당 최대 500개)
  - 최근 푸시 시간, 기본 브랜치 최신 커밋(해시·메시지·시각)
  - CI 상태(`statusCheckRollup`), 열린 이슈/PR 수, 언어, 별 수
- **계정별 필터 칩** + 전체 통합 뷰, 카드마다 소유 계정 배지.
- 통합 요약(저장소·계정·열린 PR·CI 실패), 검색, 5가지 정렬(최근 푸시·이름·별·이슈·CI 실패 우선).
- 계정별 오류(토큰 만료·권한·호출 한도)를 목록에 표시하고 나머지 계정은 계속 사용.

### GitHub Gist 무서버 DB (기본 · 자동)
- 토큰만 있으면 **비공개(Secret) Gist**를 자동으로 찾거나 만들어 `repohub-db.json`에 동기화합니다.
  - `GET /gists?per_page=100`으로 `repohub-db.json`이 든 기존 RepoHub Gist를 탐색
  - 없으면 `POST /gists` (`public: false`, 설명 `RepoHub Sync DB`)로 생성
  - 있으면 내용을 읽어 로컬 메모와 병합(최신 `updatedAt` 우선) 후 `PATCH /gists/{id}`
- 여러 계정이면 **동기화 DB로 쓸 계정**을 고를 수 있습니다(기본 첫 번째 계정).
- 공개(Public) Gist의 RepoHub DB는 메모가 노출될 수 있어 **건너뛰고 Secret Gist를 새로 만들어** 경고를 표시합니다.
- 토큰에 `gist` 권한이 없어 403/404가 오면 끊기지 않고
  “**GitHub 토큰에 gist 권한을 추가하거나 Google 시트 모드를 사용하세요**”를 표시하고 로컬 저장 유지.
- Gist 동기화에는 **classic 토큰의 `gist` 권한**이 필요합니다(fine-grained 토큰은 Gist API 미지원).

### Google Sheets 무서버 DB (선택)
- `apps-script/Code.gs` 하나를 시트의 Apps Script에 붙여넣고 웹 앱으로 배포하면 끝.
  - `doGet`: `ping` / `list` / `get`
  - `doPost`: `upsert` / `upsertMany` / `delete`
  - `notes` 시트를 자동 생성(`repoKey`, `status`, `pinned`, `note`, `updatedAt`), LockService로 동시 쓰기 보호
- 설정 화면에 **Code.gs 원클릭 복사**, 3단계 가이드, URL 입력·**연결 테스트** 버튼.
- 연결 전에는 `localStorage`에 저장하고, 연결 후에는
  - 저장할 때마다 시트로 즉시 전송(0.7초 디바운스, 실패 시 로컬 보관 후 재시도)
  - 앱을 열 때·2분마다 시트 내용을 불러와 병합 (`updatedAt` 최신 우선)

### UI · PWA
- 모바일 1열 / 데스크톱 그리드 반응형, `safe-area-inset` 대응(아이폰 노치·홈 인디케이터).
- 라이트/다크/자동 테마, 다크 모드 대비 조정.
- `manifest.webmanifest` + `sw.js` + 아이콘 → 홈 화면에 설치, 앱 셸 오프라인 캐시.
- 검색 단축키 `/`, ESC로 닫기, 카드 키보드 접근(Enter/Space), `aria-live` 상태 안내.

---

## 🚀 1. GitHub Pages에 올리기

### 방법 A — 웹에서 (가장 쉬움)
1. GitHub에서 **빈 저장소**를 만듭니다. (예: `repohub`)
2. 이 폴더의 파일을 모두 업로드합니다. (`index.html`이 저장소 루트에 오도록)
3. 저장소 **Settings → Pages → Build and deployment**
   - Source: **Deploy from a branch**
   - Branch: **main** / 폴더: **/ (root)** → Save
4. 1~2분 뒤 `https://<아이디>.github.io/repohub/` 에서 열립니다.
5. 폰에서 Safari/Chrome으로 열고 **홈 화면에 추가**하면 앱처럼 실행됩니다.

> `docs/` 폴더에 넣고 싶다면 파일을 그 폴더로 옮기고 Pages 폴더를 `/docs`로 지정하세요.
> `.nojekyll` 파일은 그대로 두세요(Jekyll 처리로 인한 파일 누락 방지).

### 방법 B — git으로
```bash
cd RepoHub
git init
git add -A
git commit -m "feat: RepoHub 멀티 GitHub + Sheets DB PWA"
git branch -M main
git remote add origin https://github.com/<아이디>/repohub.git
git push -u origin main
```

### 로컬에서 미리 보기
```bash
cd RepoHub
python3 -m http.server 8080
# http://localhost:8080
```
(`file://`로 열면 서비스 워커·클립보드가 동작하지 않으니 로컬 서버를 쓰세요.)

---

## 🔑 2. GitHub 토큰 만들기 (읽기 전용 권장)

### Fine-grained token (권장)
1. <https://github.com/settings/tokens?type=beta> → **Generate new token**
2. **Repository access**: `All repositories` (또는 보고 싶은 저장소만)
3. **Repository permissions** — 모두 **Read-only**
   - `Contents` (저장소·커밋 읽기, 필수)
   - `Issues`, `Pull requests` (이슈/PR 수)
   - `Commit statuses`, `Checks` (CI 상태)
4. 조직 저장소까지 보려면 해당 조직의 **토큰 승인**이 필요합니다.
5. 만료일을 짧게 잡고, 잃어버리면 즉시 폐기하세요.

### Classic token
- `repo` (비공개 저장소), 조직 비공개 저장소는 `read:org` 추가.
- **Gist 동기화를 쓰려면 `gist` 권한을 함께 체크**하세요. (fine-grained 토큰은 Gist API를 지원하지 않습니다.)

> 토큰은 비밀번호와 같습니다. 공용 PC에서는 사용 후 설정에서 계정을 삭제하세요.
> 이 앱은 토큰을 `api.github.com` 외부로 보내지 않습니다.

---

## 🗃️ 3. Google Sheets를 DB로 연결 (선택 · 3단계)

GitHub Gist 모드로 충분하다면 이 단계는 건너뛰어도 됩니다. 시트를 쓰려면 설정 → *동기화 DB* → **Google Sheets (웹 앱 URL)**로 전환하세요.

1. **새 스프레드시트**를 만들고 상단 메뉴 **확장 프로그램 → Apps Script**를 엽니다.
   <https://sheets.new>
2. 편집기의 기존 코드를 모두 지우고, 앱 설정 → *동기화 DB* → **Code.gs 복사**로
   복사한 내용을 붙여넣고 저장합니다. (또는 [`apps-script/Code.gs`](apps-script/Code.gs) 파일 내용 전체)
3. **배포 → 새 배포**
   - 유형: **웹 앱**
   - 다음 사용자로 실행: **나**
   - 액세스 권한: **모든 사용자**
   - **배포** → 권한 승인 → **웹 앱 URL**(`https://script.google.com/macros/s/…/exec`) 복사
4. 앱 설정 → *동기화 DB* → **Google Sheets (웹 앱 URL)** → URL 붙여넣기 → **연결 테스트** → **저장하고 동기화**

성공하면 `notes` 시트가 자동으로 생기고, 핀·상태·메모가 즉시 저장됩니다.

> ⚠️ **액세스 권한을 “모든 사용자”로** 해야 브라우저에서 호출할 수 있습니다.
> URL을 아는 사람은 누구나 메모를 읽고 쓸 수 있으므로 **민감한 정보는 메모에 적지 마세요.**
> 코드를 수정한 뒤에는 **배포 관리 → 수정 → 새 버전**으로 다시 배포하세요(URL은 그대로).

### 시트 구조
| repoKey | status | pinned | note | updatedAt |
| --- | --- | --- | --- | --- |
| `gyudong-dev/repohub` | `doing` | TRUE | PWA 배포 준비… | 2026-12-04T01:20:00.000Z |

- `repoKey` = `GitHub 로그인/저장소이름` (소문자)
- `status` = `todo` · `doing` · `review` · `done` · `hold` · (빈 값)
- 같은 항목은 `updatedAt`이 더 최신인 쪽이 이깁니다.

---

## 🔄 동기화 규칙

| 상황 | 동작 |
| --- | --- |
| 동기화 미연결 | 모든 메모를 브라우저 `localStorage`에 저장 |
| 토큰만 있고 미연결 | 기본으로 **GitHub 비공개 Gist를 자동 탐색/생성**해 동기화 |
| 저장(핀·상태·메모) | 0.7초 디바운스 후 Gist `PATCH`(시트는 `upsertMany`), 실패 시 `dirty` 표시 후 재시도 |
| 앱 열기 | Gist(또는 시트)를 읽어 로컬과 병합(최신 `updatedAt` 우선) → 남은 로컬 변경 저장 |
| 2분마다(앱이 보일 때) | 재확인 + 미전송분 저장 (다른 기기 변경 반영) |
| 연결 해제 | 로컬 데이터 유지, Gist·시트 내용은 그대로 |

메모가 저장되지 않으면 상세 화면에 **“Gist 전송 대기 중…” / “시트 전송 대기 중…”**, 하단에 미전송 건수가 표시됩니다.

---

## 🧪 테스트

Playwright로 실제 브라우저에서 전체 흐름을 검증합니다. (mock GitHub GraphQL + mock Gist API + mock Apps Script 서버)

```bash
cd RepoHub
LD_LIBRARY_PATH=/workspace/.chromedeps/root/usr/lib/x86_64-linux-gnu python3 tests/e2e.py
```

검증 항목:
- 계정 2개 추가 → 저장소 5개 통합 수집, 계정 필터·검색·정렬
- 토큰만으로 Secret Gist 자동 생성(`public:false`, 설명·`repohub-db.json`) → 메모 저장 확인
- 기존 RepoHub Gist 자동 탐색·병합, 수정 시 `PATCH`, 로컬 삭제 후 Gist에서 복구
- `gist` 권한 없는 토큰 → 한국어 안내 표시, Gist 생성 없음, 로컬 저장 유지
- 시트 연결·저장·재로드 병합, 모바일 390×844 1열 배치
- 콘솔 오류 0, 페이지 예외 0, PWA 자산(manifest·sw·icon·Code.gs) 응답 확인
- 스크린샷: `tests/screenshots/`

---

## 📁 구조

```
RepoHub/
├── index.html                # 앱 셸 (목록·상세·설정 다이얼로그)
├── assets/
│   ├── app.js                # 상태·GitHub GraphQL·Gist/시트 동기화·렌더링
│   └── styles.css            # 디자인 토큰, 라이트/다크, 반응형
├── apps-script/
│   └── Code.gs               # Google Sheets 미니 DB (복붙용)
├── icons/                    # PWA 아이콘 (192/512/maskable/apple/favicon)
├── tools/make-icons.py       # 아이콘 재생성 스크립트
├── tests/
│   ├── e2e.py                # Playwright E2E
│   ├── mock_gist.py          # GitHub Gist REST API 모크
│   ├── mock_sheet.py         # Apps Script 모크 서버
│   └── screenshots/
├── manifest.webmanifest
├── sw.js                     # 앱 셸 오프라인 캐시
├── .nojekyll
└── README.md
```

---

## 🛠 문제 해결

| 증상 | 원인 / 해결 |
| --- | --- |
| `401` 토큰 오류 | 토큰 만료·오타. 설정 → 계정 수정에서 새 토큰 입력 |
| `403` 권한/한도 | Fine-grained 권한(Contents/Issues/PR/Statuses 읽기) 또는 시간당 호출 한도 확인 |
| Gist 동기화가 “gist 권한” 안내로 멈춤 | classic 토큰에 `gist` 권한 추가(또는 Google 시트 모드로 전환). fine-grained 토큰은 Gist API 미지원 |
| 저장소가 일부만 보임 | 토큰의 Repository access 범위, 조직 승인 여부 확인 (계정당 최대 500개) |
| 시트 “연결 테스트” 실패 | ① 배포 액세스가 **모든 사용자**인지 ② URL이 `/exec`로 끝나는지 ③ 코드 저장 후 **새 버전 배포**했는지 |
| 저장은 되는데 응답을 못 읽음 | 회사·학교 네트워크에서 `script.googleusercontent.com` 차단 여부 확인. 모바일 데이터로 재시도 |
| 화면이 예전 버전 | 새로고침 2회(서비스 워커 갱신) 또는 브라우저 캐시 삭제 |
| Pages에서 404 | `index.html`이 배포 폴더 루트에 있는지, `.nojekyll` 유지 여부 확인 |
| 다크 모드가 안 됨 | 설정 → 정보 → 테마에서 **자동/라이트/다크** 선택 |

---

## 🔒 개인정보 · 보안

- GitHub 토큰: 브라우저 `localStorage`에만 저장. 시트·서버로 전송하지 않음.
- 저장소 메타데이터(이름·커밋·CI·이슈 수)는 GitHub API에서만 읽고 어디에도 저장하지 않음(화면 캐시 제외).
- Google 시트에는 **메모·상태·핀**만 저장. 계정·토큰은 저장하지 않음.
- 시트 웹 앱 URL은 사실상 비밀번호와 같습니다. 노출되면 새 배포로 URL을 바꾸세요.
- 백업 JSON에는 토큰이 포함되지 않습니다.

---

## 📌 알려진 제한

- GitHub REST/GraphQL 호출 한도는 토큰 계정 기준입니다(시간당 5,000 포인트, GraphQL 쿼리 1회=1 포인트 수준).
- 계정당 저장소 500개까지 수집합니다(100개×5페이지).
- 시트 동기화는 항목 단위 최신 우선이며, 동시에 두 기기에서 같은 항목을 고치면 `updatedAt`이 늦은 쪽이 이깁니다.
- `<dialog>`를 사용하므로 iOS Safari 15.4 이상을 권장합니다.
