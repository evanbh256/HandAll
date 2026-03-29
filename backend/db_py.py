import os
import sqlite3
from pathlib import Path
from typing import Any, Iterable, Optional

try:
    import psycopg
    from psycopg.rows import dict_row
except Exception:  # pragma: no cover - fallback when dependency not installed yet
    psycopg = None
    dict_row = None


SQLITE_DB_PATH = Path(__file__).resolve().parent / "handall.db"
ROOT_ENV_PATH = Path(__file__).resolve().parents[1] / ".env"


def _load_root_env() -> None:
    if not ROOT_ENV_PATH.exists():
        return
    for line in ROOT_ENV_PATH.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_root_env()


def _normalize_sql(sql: str) -> str:
    return sql.replace("BEGIN IMMEDIATE TRANSACTION", "BEGIN").replace("datetime('now')", "CURRENT_TIMESTAMP")


def _convert_placeholders(sql: str) -> str:
    parts: list[str] = []
    index = 0
    for char in sql:
        if char == "?":
            index += 1
            parts.append(f"%s")
        else:
            parts.append(char)
    return "".join(parts)


class CompatCursor:
    def __init__(self, cursor: Any, *, is_postgres: bool, inserted_id: Optional[int] = None) -> None:
        self._cursor = cursor
        self._is_postgres = is_postgres
        self.lastrowid = inserted_id

    def fetchone(self) -> Optional[dict[str, Any]]:
        row = self._cursor.fetchone()
        if row is None:
            return None
        if self._is_postgres:
            return dict(row)
        return dict(row)

    def fetchall(self) -> list[dict[str, Any]]:
        rows = self._cursor.fetchall()
        if self._is_postgres:
            return [dict(row) for row in rows]
        return [dict(row) for row in rows]


class CompatConnection:
    def __init__(self, conn: Any, *, is_postgres: bool) -> None:
        self._conn = conn
        self._is_postgres = is_postgres

    def execute(self, sql: str, params: Iterable[Any] = ()) -> CompatCursor:
        normalized = _normalize_sql(sql)
        inserted_id = None

        if self._is_postgres:
            text = _convert_placeholders(normalized)
            wants_insert_id = normalized.lstrip().lower().startswith("insert ") and " returning " not in normalized.lower()
            if wants_insert_id:
                text = f"{text.rstrip()} RETURNING id"
            cur = self._conn.cursor()
            cur.execute(text, tuple(params))
            if wants_insert_id:
                row = cur.fetchone()
                inserted_id = int(row["id"]) if row and row.get("id") is not None else None
                cur.close()
                cur = self._conn.cursor(row_factory=dict_row)
                if inserted_id is not None:
                    cur.execute("SELECT %s AS id", (inserted_id,))
                else:
                    cur.execute("SELECT NULL AS id")
            return CompatCursor(cur, is_postgres=True, inserted_id=inserted_id)

        cur = self._conn.execute(normalized, tuple(params))
        return CompatCursor(cur, is_postgres=False, inserted_id=getattr(cur, "lastrowid", None))

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        self._conn.close()

    def __enter__(self) -> "CompatConnection":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is None:
            try:
                self._conn.commit()
            finally:
                self._conn.close()
        else:
            try:
                self._conn.rollback()
            finally:
                self._conn.close()


def open_app_db() -> CompatConnection:
    database_url = os.getenv("DATABASE_URL", "").strip()
    if database_url:
        if psycopg is None:
            raise RuntimeError("DATABASE_URL is set but psycopg is not installed")
        conn = psycopg.connect(database_url, row_factory=dict_row)
        return CompatConnection(conn, is_postgres=True)

    conn = sqlite3.connect(SQLITE_DB_PATH)
    conn.row_factory = sqlite3.Row
    return CompatConnection(conn, is_postgres=False)
