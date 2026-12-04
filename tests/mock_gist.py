"""RepoHub 테스트용 GitHub Gist REST API 모크.

Playwright route 가 `https://api.github.com/gists*` 요청을 이 모듈로 넘기면,
실제 Gist API와 같은 모양(JSON, secret/public, files)으로 응답한다.
- GET    /gists?per_page=100&page=n  목록
- GET    /gists/{id}                 조회
- POST   /gists                      생성
- PATCH  /gists/{id}                 파일 내용 수정

`github_pat_nogist9999` 토큰은 gist 권한이 없는 계정처럼 403을 돌려준다.
"""
from __future__ import annotations

import itertools
import json
from datetime import datetime, timezone

DB_FILE = "repohub-db.json"
DESCRIPTION = "RepoHub Sync DB"

GISTS: dict[str, dict] = {}
CALLS: list[dict] = []
BLOCKED_TOKENS = {"github_pat_nogist9999"}

_seq = itertools.count(1)


def reset() -> None:
    GISTS.clear()
    CALLS.clear()
    global _seq
    _seq = itertools.count(1)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _file(name: str, content: str) -> dict:
    return {
        "filename": name,
        "type": "text/plain",
        "language": "JSON" if name.endswith(".json") else "Markdown",
        "size": len(content.encode()),
        "truncated": False,
        "content": content,
        "raw_url": f"https://gist.githubusercontent.com/mock/raw/{name}",
    }


def _view(gist: dict) -> dict:
    """내부 정렬용 키(_order)를 뺀 API 응답 모양."""
    return {k: v for k, v in json.loads(json.dumps(gist)).items() if not k.startswith("_")}


def seed(
    notes: list[dict] | None = None,
    *,
    gist_id: str = "gistseeded01",
    description: str = DESCRIPTION,
    public: bool = False,
    with_db: bool = True,
    extra_files: dict[str, str] | None = None,
) -> str:
    """테스트용 Gist를 심는다. with_db=False면 RepoHub DB가 없는 다른 Gist."""
    files: dict[str, dict] = {}
    if with_db:
        content = json.dumps(
            {
                "app": "RepoHub",
                "version": 1,
                "updatedAt": _now(),
                "notes": notes or [],
            },
            ensure_ascii=False,
            indent=2,
        )
        files[DB_FILE] = _file(DB_FILE, content)
    for name, content in (extra_files or {}).items():
        files[name] = _file(name, content)
    GISTS[gist_id] = {
        "id": gist_id,
        "description": description,
        "public": public,
        "html_url": f"https://gist.github.com/{gist_id}",
        "created_at": _now(),
        "updated_at": _now(),
        "_order": next(_seq),
        "files": files,
    }
    return gist_id


def stored_notes(gist_id: str) -> list[dict]:
    """Gist의 repohub-db.json에 저장된 메모 목록."""
    gist = GISTS.get(gist_id)
    if not gist or DB_FILE not in gist["files"]:
        return []
    try:
        db = json.loads(gist["files"][DB_FILE]["content"])
    except (KeyError, json.JSONDecodeError):
        return []
    notes = db.get("notes") if isinstance(db, dict) else db
    return notes if isinstance(notes, list) else []


def handle(method: str, path: str, query: dict, token: str, body: dict | None) -> tuple[int, object]:
    CALLS.append({"method": method, "path": path, "query": query, "token": token})

    if token in BLOCKED_TOKENS:
        return 403, {"message": "You do not have permission to access this resource."}

    body = body or {}

    if path == "/gists" and method == "GET":
        per_page = int((query.get("per_page") or ["30"])[0])
        page = int((query.get("page") or ["1"])[0])
        ordered = sorted(GISTS.values(), key=lambda g: g["_order"], reverse=True)
        start = max(0, (page - 1) * per_page)
        return 200, [_view(gist) for gist in ordered[start:start + per_page]]

    if path == "/gists" and method == "POST":
        gist_id = f"gistcreated{next(_seq):02d}"
        files: dict[str, dict] = {}
        for name, spec in (body.get("files") or {}).items():
            content = spec.get("content") if isinstance(spec, dict) else str(spec)
            files[name] = _file(name, content or "")
        gist = {
            "id": gist_id,
            "description": body.get("description") or "",
            "public": bool(body.get("public")),
            "html_url": f"https://gist.github.com/{gist_id}",
            "created_at": _now(),
            "updated_at": _now(),
            "_order": next(_seq),
            "files": files,
        }
        GISTS[gist_id] = gist
        return 201, _view(gist)

    if path.startswith("/gists/"):
        gist_id = path.split("/gists/", 1)[1]
        gist = GISTS.get(gist_id)
        if not gist:
            return 404, {"message": "Not Found"}
        if method == "GET":
            return 200, _view(gist)
        if method == "PATCH":
            if isinstance(body.get("description"), str):
                gist["description"] = body["description"]
            for name, spec in (body.get("files") or {}).items():
                if spec is None:
                    gist["files"].pop(name, None)
                    continue
                content = spec.get("content") if isinstance(spec, dict) else str(spec)
                gist["files"][name] = _file(name, content or "")
            gist["updated_at"] = _now()
            gist["_order"] = next(_seq)
            return 200, _view(gist)
        return 404, {"message": "Not Found"}

    return 404, {"message": "Not Found"}
