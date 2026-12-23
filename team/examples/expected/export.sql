SELECT id AS task_id
FROM tasks
WHERE project = :project AND state = :state
ORDER BY id ASC;
