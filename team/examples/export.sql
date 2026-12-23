-- Source for CSV export. The caller supplies project, state, size and offset.
-- tasks(id INTEGER PRIMARY KEY, project TEXT, state TEXT)
SELECT id
FROM tasks
WHERE project = :project AND state = :state
ORDER BY id
LIMIT :size OFFSET :offset;
