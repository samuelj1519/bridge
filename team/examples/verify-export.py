"""Independently replay the desktop export against new in-memory fixtures."""
import sqlite3
import sys
import time


def authorize(operation, table, column, database, trigger):
    if operation == sqlite3.SQLITE_SELECT:
        return sqlite3.SQLITE_OK
    if operation == sqlite3.SQLITE_READ and database == "main" and table == "tasks":
        return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY


def verify(query):
    ids = [9, 101, -23, 10, 0, 2, 2**53 + 1, -1, 99, 100, 3]
    rows = [(key, "A_1", "open") for key in ids]
    rows += [(5, "Ab1", "open"), (8, "A_1", "closed"), (7, "A_1", "Open"),
             (6, "R&D's café", "to do"), (17, None, "open"), (41, "A_1", None)]
    filters = [("A_1", "open"), ("A_1", "closed"), ("Ab1", "open"),
               ("R&D's café", "to do"), ("Ab1", "closed"), ("missing", "open")]
    pages = [(1, 0), (2, 2), (3, 9), (6, 12), (50, 0)]
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("PRAGMA reverse_unordered_selects=ON")
    db.execute("CREATE TABLE tasks(id INTEGER PRIMARY KEY, project TEXT, state TEXT)")
    db.executemany("INSERT INTO tasks VALUES (?,?,?)", rows)
    db.execute("PRAGMA query_only=ON")
    deadline = time.monotonic() + 2
    db.set_progress_handler(lambda: time.monotonic() > deadline, 500)
    db.set_authorizer(authorize)
    bad_headers = bad_rows = 0
    for project, state in filters:
        expected = sorted((key,) for key, p, s in rows if p == project and s == state)
        for size, offset in pages:
            cursor = db.execute(query, dict(project=project, state=state, size=size, offset=offset))
            bad_headers += [col[0] for col in cursor.description] != ["task_id"]
            result = cursor.fetchmany(len(expected) + 1)
            bad_rows += result != expected or any(type(row[0]) is not int for row in result)
    print(f"cases={len(filters)*len(pages)} bad_headers={bad_headers} bad_rows={bad_rows}")
    return int(bool(bad_headers or bad_rows))


try:
    data = sys.stdin.buffer.read(32769)
    if len(data) > 32768:
        raise ValueError
    sys.exit(verify(data.decode("utf-8")))
except (ValueError, sqlite3.Error, sqlite3.Warning, TypeError):
    sys.exit("Invalid or disallowed query")
