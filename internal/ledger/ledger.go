// Package ledger stores Bridge's small internal JSON control snapshot in a
// private directory locked exclusively for one sender process at a time.
package ledger

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

const (
	// MaxSnapshotBytes bounds the size of the internal control snapshot JSON.
	MaxSnapshotBytes = 1 << 20

	ledgerApplicationID = int64(0x42524447) // "BRDG"
	ledgerSchemaVersion = int64(1)
	busyTimeoutMS       = 5000

	minSQLiteMajor = 3
	minSQLiteMinor = 46
	minSQLitePatch = 1
)

var (
	// ErrLocked indicates another active Store already holds the directory lock.
	ErrLocked = errors.New("ledger: directory is locked")
	// ErrClosed indicates the Store has already been closed.
	ErrClosed = errors.New("ledger: store is closed")
	// ErrInvalidSnapshot indicates the snapshot is empty, invalid UTF-8/JSON, not a JSON object, or oversized.
	ErrInvalidSnapshot = errors.New("ledger: invalid control snapshot")
	// ErrUnsafeDir indicates an invalid path, symlink, hardlink, wrong owner, or insecure permissions.
	ErrUnsafeDir = errors.New("ledger: unsafe directory or file")
	// ErrUnsupportedVersion indicates an existing Bridge ledger has an unsupported user_version.
	ErrUnsupportedVersion = errors.New("ledger: unsupported schema version")
	// ErrIncompatibleSchema indicates the database file does not belong to Bridge's ledger format.
	ErrIncompatibleSchema = errors.New("ledger: incompatible database format")
	// ErrCorrupted indicates database corruption, missing files/rows, or invariant violation.
	ErrCorrupted = errors.New("ledger: corrupted state")
)

type sqliteHandle struct {
	dir      string
	lockFile *os.File
	db       *sql.DB
	conn     *sql.Conn
}

func (h *sqliteHandle) ensurePrivateFiles() error {
	return ensureFilesPrivate(
		filepath.Join(h.dir, dbFileName),
		filepath.Join(h.dir, walFileName),
		filepath.Join(h.dir, shmFileName),
	)
}

func (h *sqliteHandle) close() error {
	var errs []error
	if h.conn != nil {
		if err := h.conn.Close(); err != nil {
			errs = append(errs, fmt.Errorf("close sqlite conn: %w", err))
		}
		h.conn = nil
	}
	if h.db != nil {
		if err := h.db.Close(); err != nil {
			errs = append(errs, fmt.Errorf("close sqlite db: %w", err))
		}
		h.db = nil
	}
	if h.lockFile != nil {
		if err := syscall.Flock(int(h.lockFile.Fd()), syscall.LOCK_UN); err != nil {
			errs = append(errs, fmt.Errorf("unlock directory: %w", err))
		}
		if err := h.lockFile.Close(); err != nil {
			errs = append(errs, fmt.Errorf("close lock file: %w", err))
		}
		h.lockFile = nil
	}
	return errors.Join(errs...)
}

type ledgerFormat struct {
	schemaVersion int64
	lockMarker    string
	initNew       func(ctx context.Context, conn *sql.Conn) error
	verifyOpen    func(ctx context.Context, conn *sql.Conn) error
}

// Store persists a single small JSON control snapshot inside an exclusively
// locked private directory. Within a process, a Store is owned by one sender.
type Store struct {
	mu sync.Mutex
	sqliteHandle
	closed bool
}

// Open validates dir, acquires a non-blocking exclusive directory lock, opens
// and verifies the SQLite WAL ledger, and returns a single-connection Store.
func Open(dir string) (*Store, error) {
	h, err := openSQLiteLedger(dir, ledgerFormat{
		schemaVersion: ledgerSchemaVersion,
		lockMarker:    lockInitMarker,
		initNew:       initializeNewLedger,
		verifyOpen:    verifyExistingLedger,
	})
	if err != nil {
		return nil, err
	}
	return &Store{sqliteHandle: h}, nil
}

func openSQLiteLedger(dir string, format ledgerFormat) (sqliteHandle, error) {
	cleanDir, err := validateAndPrepareDir(dir)
	if err != nil {
		return sqliteHandle{}, err
	}

	lockFile, err := acquireDirLock(cleanDir)
	if err != nil {
		return sqliteHandle{}, err
	}

	var (
		db    *sql.DB
		conn  *sql.Conn
		isNew bool
	)
	dbPath := filepath.Join(cleanDir, dbFileName)
	walPath := filepath.Join(cleanDir, walFileName)
	shmPath := filepath.Join(cleanDir, shmFileName)

	cleanup := func() {
		if conn != nil {
			_ = conn.Close()
		}
		if db != nil {
			_ = db.Close()
		}
		if isNew {
			_ = os.Remove(dbPath)
			_ = os.Remove(walPath)
			_ = os.Remove(shmPath)
		}
		_ = syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)
		_ = lockFile.Close()
	}

	if err := verifyDirStrict(cleanDir); err != nil {
		cleanup()
		return sqliteHandle{}, err
	}

	dbExists, dbSize, err := checkLedgerFile(dbPath)
	if err != nil {
		cleanup()
		return sqliteHandle{}, err
	}
	walExists, _, err := checkLedgerFile(walPath)
	if err != nil {
		cleanup()
		return sqliteHandle{}, err
	}
	shmExists, _, err := checkLedgerFile(shmPath)
	if err != nil {
		cleanup()
		return sqliteHandle{}, err
	}
	lockMarker, err := readLockMarker(lockFile)
	if err != nil {
		cleanup()
		return sqliteHandle{}, err
	}
	lockInit := lockMarker != ""

	if !dbExists {
		if lockInit {
			cleanup()
			return sqliteHandle{}, fmt.Errorf("%w: missing %s in initialized ledger directory", ErrCorrupted, dbFileName)
		}
		if walExists || shmExists {
			cleanup()
			return sqliteHandle{}, fmt.Errorf("%w: orphaned WAL/SHM file without %s", ErrCorrupted, dbFileName)
		}
		isNew = true
	} else if dbSize == 0 {
		cleanup()
		return sqliteHandle{}, fmt.Errorf("%w: truncated 0-byte %s", ErrCorrupted, dbFileName)
	}

	if !isNew && lockMarker != "" && lockMarker != format.lockMarker && strings.HasPrefix(lockMarker, "bridge-ledger-v") {
		cleanup()
		return sqliteHandle{}, fmt.Errorf("%w: lock marker %q does not match expected %q", ErrUnsupportedVersion, strings.TrimSpace(lockMarker), strings.TrimSpace(format.lockMarker))
	}

	if isNew {
		fd, err := syscall.Open(dbPath, syscall.O_CREAT|syscall.O_EXCL|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
		if err != nil {
			cleanup()
			return sqliteHandle{}, fmt.Errorf("%w: create %s: %v", ErrUnsafeDir, dbPath, err)
		}
		_ = syscall.Close(fd)
	}

	// Do not force journal_mode=WAL in the DSN so existing wrong-version or
	// foreign databases are never modified before header inspection.
	dsn := (&url.URL{
		Scheme:   "file",
		Path:     dbPath,
		RawQuery: fmt.Sprintf("_pragma=foreign_keys(1)&_pragma=busy_timeout(%d)&_pragma=synchronous(FULL)", busyTimeoutMS),
	}).String()

	db, err = sql.Open("sqlite", dsn)
	if err != nil {
		cleanup()
		return sqliteHandle{}, fmt.Errorf("open sqlite %s: %w", dbPath, err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)

	ctx := context.Background()
	conn, err = db.Conn(ctx)
	if err != nil {
		cleanup()
		if !isNew {
			return sqliteHandle{}, fmt.Errorf("%w: pin sqlite connection: %w", ErrCorrupted, err)
		}
		return sqliteHandle{}, fmt.Errorf("pin sqlite connection: %w", err)
	}

	var sqliteVersion string
	if err := conn.QueryRowContext(ctx, `SELECT sqlite_version()`).Scan(&sqliteVersion); err != nil {
		cleanup()
		return sqliteHandle{}, fmt.Errorf("query sqlite_version: %w", err)
	}
	if err := validateSQLiteVersion(sqliteVersion); err != nil {
		cleanup()
		return sqliteHandle{}, err
	}

	if !isNew {
		if err := verifyHeaderVersion(ctx, conn, format.schemaVersion); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
	}

	if err := configureAndVerifyPragmas(ctx, conn); err != nil {
		cleanup()
		return sqliteHandle{}, err
	}

	if isNew {
		if err := format.initNew(ctx, conn); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
		if err := markLockInitializedWith(lockFile, format.lockMarker); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
		if err := ensureFilesPrivate(dbPath, walPath, shmPath); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
		if err := syncDir(cleanDir); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
	} else {
		if err := format.verifyOpen(ctx, conn); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
		if !lockInit {
			if err := markLockInitializedWith(lockFile, format.lockMarker); err != nil {
				cleanup()
				return sqliteHandle{}, err
			}
		}
		if err := ensureFilesPrivate(walPath, shmPath); err != nil {
			cleanup()
			return sqliteHandle{}, err
		}
	}

	return sqliteHandle{
		dir:      cleanDir,
		lockFile: lockFile,
		db:       db,
		conn:     conn,
	}, nil
}

// Load returns the stored control snapshot bytes, or (nil, nil) if no snapshot
// has been saved yet.
func (s *Store) Load() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return nil, ErrClosed
	}

	_, payload, err := readAndVerifySnapshotRow(context.Background(), s.conn)
	if err != nil {
		return nil, err
	}
	if payload == nil {
		return nil, nil
	}
	return bytes.Clone(payload), nil
}

// Save validates snapshot as a non-empty UTF-8 JSON object within
// MaxSnapshotBytes and persists it atomically to the singleton row.
func (s *Store) Save(snapshot []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return ErrClosed
	}
	if err := validateSnapshot(snapshot); err != nil {
		return err
	}
	if err := s.ensurePrivateFiles(); err != nil {
		return fmt.Errorf("enforce private ledger permissions before save: %w", err)
	}

	ctx := context.Background()
	tx, err := s.conn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin save transaction: %w", err)
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	res, err := tx.ExecContext(
		ctx,
		`UPDATE control_snapshot SET has_snapshot = 1, revision = revision + 1, payload = ? WHERE id = 1`,
		bytes.Clone(snapshot),
	)
	if err != nil {
		return fmt.Errorf("update control_snapshot row: %w", err)
	}
	rows, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("check updated control_snapshot rows: %w", err)
	}
	if rows != 1 {
		return fmt.Errorf("%w: expected 1 updated row in control_snapshot, got %d", ErrCorrupted, rows)
	}

	if err := s.ensurePrivateFiles(); err != nil {
		return fmt.Errorf("enforce private ledger permissions before commit: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit save transaction: %w", err)
	}
	tx = nil
	return nil
}

// Close closes the pinned SQLite connection, database handle, and directory lock
// without deleting the lock file. Close is idempotent.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closed {
		return nil
	}
	s.closed = true
	return s.close()
}

func validateSQLiteVersion(version string) error {
	parts := strings.Split(strings.TrimSpace(version), ".")
	if len(parts) < 3 {
		return fmt.Errorf("unsupported sqlite version %q", version)
	}
	major, err1 := strconv.Atoi(parts[0])
	minor, err2 := strconv.Atoi(parts[1])
	patch, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return fmt.Errorf("invalid sqlite version %q", version)
	}
	if major != minSQLiteMajor {
		if major < minSQLiteMajor {
			return fmt.Errorf("sqlite version %s is below minimum %d.%d.%d for WAL stability", version, minSQLiteMajor, minSQLiteMinor, minSQLitePatch)
		}
		return nil
	}
	if minor < minSQLiteMinor || (minor == minSQLiteMinor && patch < minSQLitePatch) {
		return fmt.Errorf("sqlite version %s is below minimum %d.%d.%d for WAL stability", version, minSQLiteMajor, minSQLiteMinor, minSQLitePatch)
	}
	return nil
}

func verifyHeaderVersion(ctx context.Context, conn *sql.Conn, wantVersion int64) error {
	var appID int64
	if err := conn.QueryRowContext(ctx, `PRAGMA application_id`).Scan(&appID); err != nil {
		return fmt.Errorf("%w: read application_id: %v", ErrCorrupted, err)
	}
	var userVersion int64
	if err := conn.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&userVersion); err != nil {
		return fmt.Errorf("%w: read user_version: %v", ErrCorrupted, err)
	}
	if appID != ledgerApplicationID {
		return fmt.Errorf("%w: application_id=%#x, want %#x", ErrIncompatibleSchema, appID, ledgerApplicationID)
	}
	if userVersion != wantVersion {
		return fmt.Errorf("%w: user_version=%d, want %d", ErrUnsupportedVersion, userVersion, wantVersion)
	}
	return nil
}

func configureAndVerifyPragmas(ctx context.Context, conn *sql.Conn) error {
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = ON`); err != nil {
		return fmt.Errorf("enable foreign_keys: %w", err)
	}
	var fk int
	if err := conn.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		return fmt.Errorf("verify foreign_keys=%d err=%v, want 1", fk, err)
	}

	if _, err := conn.ExecContext(ctx, fmt.Sprintf(`PRAGMA busy_timeout = %d`, busyTimeoutMS)); err != nil {
		return fmt.Errorf("set busy_timeout: %w", err)
	}
	var busy int
	if err := conn.QueryRowContext(ctx, `PRAGMA busy_timeout`).Scan(&busy); err != nil || busy != busyTimeoutMS {
		return fmt.Errorf("verify busy_timeout=%d err=%v, want %d", busy, err, busyTimeoutMS)
	}

	if _, err := conn.ExecContext(ctx, `PRAGMA synchronous = FULL`); err != nil {
		return fmt.Errorf("set synchronous=FULL: %w", err)
	}
	var syncMode int
	if err := conn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&syncMode); err != nil || syncMode != 2 {
		return fmt.Errorf("verify synchronous=%d err=%v, want 2", syncMode, err)
	}

	var journalMode string
	if err := conn.QueryRowContext(ctx, `PRAGMA journal_mode = WAL`).Scan(&journalMode); err != nil {
		return fmt.Errorf("enable WAL journal_mode: %w", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		return fmt.Errorf("verify journal_mode=%q, want wal", journalMode)
	}
	var verifiedMode string
	if err := conn.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&verifiedMode); err != nil || !strings.EqualFold(verifiedMode, "wal") {
		return fmt.Errorf("re-verify journal_mode=%q err=%v, want wal", verifiedMode, err)
	}
	return nil
}

func initializeNewLedger(ctx context.Context, conn *sql.Conn) error {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin ledger init tx: %w", err)
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	stmts := []string{
		fmt.Sprintf(`CREATE TABLE control_snapshot (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			has_snapshot INTEGER NOT NULL CHECK (has_snapshot IN (0, 1)),
			revision INTEGER NOT NULL CHECK (revision >= 0),
			payload BLOB,
			CHECK (
				(has_snapshot = 0 AND revision = 0 AND payload IS NULL) OR
				(has_snapshot = 1 AND revision > 0 AND payload IS NOT NULL AND length(payload) > 0 AND length(payload) <= %d)
			)
		) STRICT`, MaxSnapshotBytes),
		`INSERT INTO control_snapshot (id, has_snapshot, revision, payload) VALUES (1, 0, 0, NULL)`,
		fmt.Sprintf(`PRAGMA application_id = %d`, ledgerApplicationID),
		fmt.Sprintf(`PRAGMA user_version = %d`, ledgerSchemaVersion),
	}
	for _, stmt := range stmts {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("init ledger statement: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit ledger init tx: %w", err)
	}
	tx = nil
	return nil
}

func verifyExistingLedger(ctx context.Context, conn *sql.Conn) error {
	var check string
	if err := conn.QueryRowContext(ctx, `PRAGMA integrity_check(1)`).Scan(&check); err != nil {
		return fmt.Errorf("%w: integrity_check failed: %v", ErrCorrupted, err)
	}
	if check != "ok" {
		return fmt.Errorf("%w: integrity_check=%q", ErrCorrupted, check)
	}

	var tableCount int
	if err := conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'control_snapshot'`).Scan(&tableCount); err != nil {
		return fmt.Errorf("%w: inspect schema: %v", ErrCorrupted, err)
	}
	if tableCount != 1 {
		return fmt.Errorf("%w: missing control_snapshot table", ErrCorrupted)
	}

	var rowCount int
	if err := conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM control_snapshot`).Scan(&rowCount); err != nil {
		return fmt.Errorf("%w: count control_snapshot rows: %v", ErrCorrupted, err)
	}
	if rowCount != 1 {
		return fmt.Errorf("%w: expected 1 control_snapshot row, got %d", ErrCorrupted, rowCount)
	}

	_, _, err := readAndVerifySnapshotRow(ctx, conn)
	return err
}

func readAndVerifySnapshotRow(ctx context.Context, conn *sql.Conn) (int64, []byte, error) {
	var (
		hasSnapshot int64
		revision    int64
		payload     []byte
	)
	err := conn.QueryRowContext(ctx, `SELECT has_snapshot, revision, payload FROM control_snapshot WHERE id = 1`).Scan(&hasSnapshot, &revision, &payload)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil, fmt.Errorf("%w: missing singleton row in control_snapshot", ErrCorrupted)
		}
		return 0, nil, fmt.Errorf("%w: read control_snapshot row: %v", ErrCorrupted, err)
	}

	switch hasSnapshot {
	case 0:
		if revision != 0 || payload != nil {
			return 0, nil, fmt.Errorf("%w: empty snapshot row has revision=%d payloadLen=%d", ErrCorrupted, revision, len(payload))
		}
		return 0, nil, nil
	case 1:
		if revision <= 0 {
			return 0, nil, fmt.Errorf("%w: stored snapshot has non-positive revision %d", ErrCorrupted, revision)
		}
		if err := validateSnapshot(payload); err != nil {
			return 0, nil, fmt.Errorf("%w: stored snapshot invalid: %v", ErrCorrupted, err)
		}
		return revision, payload, nil
	default:
		return 0, nil, fmt.Errorf("%w: invalid has_snapshot=%d", ErrCorrupted, hasSnapshot)
	}
}

func validateSnapshot(snapshot []byte) error {
	if len(snapshot) == 0 {
		return fmt.Errorf("%w: empty snapshot", ErrInvalidSnapshot)
	}
	if len(snapshot) > MaxSnapshotBytes {
		return fmt.Errorf("%w: snapshot size %d exceeds %d bytes", ErrInvalidSnapshot, len(snapshot), MaxSnapshotBytes)
	}
	if !utf8.Valid(snapshot) {
		return fmt.Errorf("%w: snapshot is not valid UTF-8", ErrInvalidSnapshot)
	}
	trimmed := bytes.TrimSpace(snapshot)
	if len(trimmed) == 0 || trimmed[0] != '{' || trimmed[len(trimmed)-1] != '}' {
		return fmt.Errorf("%w: snapshot must be a JSON object", ErrInvalidSnapshot)
	}
	if !json.Valid(trimmed) {
		return fmt.Errorf("%w: snapshot is not valid JSON", ErrInvalidSnapshot)
	}
	return nil
}

func ensureFilesPrivate(paths ...string) error {
	for _, p := range paths {
		if err := ensureFilePrivate(p); err != nil {
			return err
		}
	}
	return nil
}
