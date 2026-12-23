package ledger

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func newLedgerDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "ledger")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	return dir
}

func sha256File(t *testing.T, path string) [32]byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return sha256.Sum256(data)
}

func TestOpenFreshEmptyLoadAndReopen(t *testing.T) {
	dir := newLedgerDir(t)

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open fresh dir: %v", err)
	}

	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load fresh: %v", err)
	}
	if got != nil {
		t.Fatalf("Load fresh = %q, want nil", got)
	}

	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Lock file must not be deleted on Close.
	if _, err := os.Lstat(filepath.Join(dir, lockFileName)); err != nil {
		t.Fatalf("lock file missing after Close: %v", err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("reopen empty ledger: %v", err)
	}
	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()

	got2, err := s2.Load()
	if err != nil {
		t.Fatalf("Load after reopen: %v", err)
	}
	if got2 != nil {
		t.Fatalf("Load after reopen = %q, want nil", got2)
	}
}

func TestSaveLoadOverwriteIsolationAndRestart(t *testing.T) {
	dir := newLedgerDir(t)

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	snap1 := []byte(`{"work":"alpha","epoch":1}`)
	input := append([]byte(nil), snap1...)
	if err := s.Save(input); err != nil {
		t.Fatalf("Save snap1: %v", err)
	}
	// Mutating caller's input buffer must not affect stored or loaded bytes.
	input[2] = 'X'

	got1, err := s.Load()
	if err != nil {
		t.Fatalf("Load snap1: %v", err)
	}
	if !bytes.Equal(got1, snap1) {
		t.Fatalf("Load snap1 = %q, want %q", got1, snap1)
	}
	// Mutating returned slice must not affect subsequent Loads.
	got1[2] = 'Y'
	got1Again, err := s.Load()
	if err != nil {
		t.Fatalf("Load snap1 again: %v", err)
	}
	if !bytes.Equal(got1Again, snap1) {
		t.Fatalf("Load snap1 again = %q, want %q", got1Again, snap1)
	}

	snap2 := []byte(`{"work":"alpha","epoch":2,"holder":"agent-b"}`)
	if err := s.Save(snap2); err != nil {
		t.Fatalf("Save snap2: %v", err)
	}

	var count int
	if err := s.conn.QueryRowContext(context.Background(), `SELECT COUNT(*) FROM control_snapshot`).Scan(&count); err != nil {
		t.Fatalf("count rows: %v", err)
	}
	if count != 1 {
		t.Fatalf("row count = %d, want 1", count)
	}

	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()

	got2, err := s2.Load()
	if err != nil {
		t.Fatalf("Load after restart: %v", err)
	}
	if !bytes.Equal(got2, snap2) {
		t.Fatalf("Load after restart = %q, want %q", got2, snap2)
	}
}

func TestExclusiveLockSameProcess(t *testing.T) {
	dir := newLedgerDir(t)

	s1, err := Open(dir)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}

	s2, err := Open(dir)
	if !errors.Is(err, ErrLocked) {
		if s2 != nil {
			_ = s2.Close()
		}
		_ = s1.Close()
		t.Fatalf("second Open error = %v, want ErrLocked", err)
	}

	if err := s1.Close(); err != nil {
		t.Fatalf("Close s1: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, lockFileName)); err != nil {
		t.Fatalf("lock file missing after Close: %v", err)
	}

	s3, err := Open(dir)
	if err != nil {
		t.Fatalf("Open after Close: %v", err)
	}
	if err := s3.Close(); err != nil {
		t.Fatalf("Close s3: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, lockFileName)); err != nil {
		t.Fatalf("lock file missing after second Close: %v", err)
	}
}

func TestHelperHoldLock(t *testing.T) {
	dir := os.Getenv("BRIDGE_LEDGER_HELPER_DIR")
	if dir == "" {
		return
	}

	s, err := Open(dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "helper Open: %v\n", err)
		os.Exit(2)
	}
	if err := s.Save([]byte(`{"holder":"child-process","epoch":7}`)); err != nil {
		fmt.Fprintf(os.Stderr, "helper Save: %v\n", err)
		os.Exit(3)
	}
	fmt.Println("READY")
	time.Sleep(30 * time.Second)
	runtime.KeepAlive(s)
}

func TestExclusiveLockCrossProcessAndReleaseOnExit(t *testing.T) {
	dir := newLedgerDir(t)

	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperHoldLock$")
	cmd.Env = append(os.Environ(), "BRIDGE_LEDGER_HELPER_DIR="+dir)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Start(); err != nil {
		t.Fatalf("Start helper: %v", err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	buf := make([]byte, 64)
	n, err := stdout.Read(buf)
	if err != nil && !errors.Is(err, io.EOF) {
		t.Fatalf("read helper READY: %v (stderr=%s)", err, stderr.String())
	}
	if !strings.Contains(string(buf[:n]), "READY") {
		t.Fatalf("unexpected helper output %q (stderr=%s)", string(buf[:n]), stderr.String())
	}

	s, err := Open(dir)
	if !errors.Is(err, ErrLocked) {
		if s != nil {
			_ = s.Close()
		}
		t.Fatalf("parent Open while child holds lock = %v, want ErrLocked", err)
	}

	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill helper: %v", err)
	}
	_ = cmd.Wait()

	if _, err := os.Lstat(filepath.Join(dir, lockFileName)); err != nil {
		t.Fatalf("lock file missing after child exit: %v", err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("parent Open after child killed: %v", err)
	}
	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()

	got, err := s2.Load()
	if err != nil {
		t.Fatalf("Load after child killed: %v", err)
	}
	want := []byte(`{"holder":"child-process","epoch":7}`)
	if !bytes.Equal(got, want) {
		t.Fatalf("Load = %q, want %q", got, want)
	}
}

func assertStorePragmas(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()

	var sqliteVer string
	if err := s.conn.QueryRowContext(ctx, `SELECT sqlite_version()`).Scan(&sqliteVer); err != nil {
		t.Fatalf("query sqlite_version: %v", err)
	}
	t.Logf("modernc.org/sqlite bundled sqlite_version=%s", sqliteVer)

	var fk int
	if err := s.conn.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		t.Fatalf("PRAGMA foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Fatalf("foreign_keys = %d, want 1", fk)
	}

	var busy int
	if err := s.conn.QueryRowContext(ctx, `PRAGMA busy_timeout`).Scan(&busy); err != nil {
		t.Fatalf("PRAGMA busy_timeout: %v", err)
	}
	if busy != busyTimeoutMS {
		t.Fatalf("busy_timeout = %d, want %d", busy, busyTimeoutMS)
	}

	var syncMode int
	if err := s.conn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatalf("PRAGMA synchronous: %v", err)
	}
	if syncMode != 2 {
		t.Fatalf("synchronous = %d, want 2 (FULL)", syncMode)
	}

	var journalMode string
	if err := s.conn.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		t.Fatalf("PRAGMA journal_mode: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}

	if got := s.db.Stats().MaxOpenConnections; got != 1 {
		t.Fatalf("MaxOpenConnections = %d, want 1", got)
	}
}

func TestSQLitePragmasAndVersionCheck(t *testing.T) {
	dir := newLedgerDir(t)

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open fresh: %v", err)
	}
	assertStorePragmas(t, s)
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("Open existing: %v", err)
	}
	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()
	assertStorePragmas(t, s2)

	badVersions := []string{"", "bad", "3.6", "3.6.23", "3.7.0", "3.46.0", "2.99.99"}
	for _, v := range badVersions {
		if err := validateSQLiteVersion(v); err == nil {
			t.Fatalf("validateSQLiteVersion(%q) = nil, want error", v)
		}
	}

	goodVersions := []string{"3.46.1", "3.47.0", "3.51.0", "4.0.0"}
	for _, v := range goodVersions {
		if err := validateSQLiteVersion(v); err != nil {
			t.Fatalf("validateSQLiteVersion(%q) = %v, want nil", v, err)
		}
	}
}

func TestSaveRejectsEmptyAndInvalidSnapshotsWithoutClobbering(t *testing.T) {
	dir := newLedgerDir(t)

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()

	valid := []byte(`{"epoch":3,"valid":true}`)
	if err := s.Save(valid); err != nil {
		t.Fatalf("Save valid: %v", err)
	}

	invalidPayloads := [][]byte{
		nil,
		{},
		[]byte("   \t\n "),
		[]byte("null"),
		[]byte("true"),
		[]byte("false"),
		[]byte("123"),
		[]byte(`"str"`),
		[]byte("[]"),
		[]byte(`{"a":1`),
		[]byte(`{"a":1} extra`),
		[]byte("{\"k\":\"\xff\"}"),
		append([]byte(`{"k":"`), append(bytes.Repeat([]byte("a"), MaxSnapshotBytes), []byte(`"}`)...)...),
	}

	for i, payload := range invalidPayloads {
		if err := s.Save(payload); !errors.Is(err, ErrInvalidSnapshot) {
			t.Fatalf("case %d: Save invalid error = %v, want ErrInvalidSnapshot", i, err)
		}
	}

	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load after invalid saves: %v", err)
	}
	if !bytes.Equal(got, valid) {
		t.Fatalf("Load after invalid saves = %q, want %q", got, valid)
	}
}

func createRawSQLiteDB(t *testing.T, path string, stmts ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("sql.Open %s: %v", path, err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatalf("chmod %s: %v", path, err)
	}
}

func TestRejectWrongVersionAndForeignDBWithoutModifying(t *testing.T) {
	for _, ver := range []int64{0, 2, 99} {
		t.Run(fmt.Sprintf("user_version_%d", ver), func(t *testing.T) {
			dir := newLedgerDir(t)
			dbPath := filepath.Join(dir, dbFileName)
			createRawSQLiteDB(
				t,
				dbPath,
				fmt.Sprintf(`PRAGMA application_id = %d`, ledgerApplicationID),
				fmt.Sprintf(`PRAGMA user_version = %d`, ver),
				`CREATE TABLE dummy (id INTEGER PRIMARY KEY)`,
			)
			before := sha256File(t, dbPath)

			s, err := Open(dir)
			if !errors.Is(err, ErrUnsupportedVersion) {
				if s != nil {
					_ = s.Close()
				}
				t.Fatalf("Open wrong version %d error = %v, want ErrUnsupportedVersion", ver, err)
			}

			after := sha256File(t, dbPath)
			if before != after {
				t.Fatalf("DB file mutated on rejected wrong-version Open")
			}
		})
	}

	t.Run("foreign_db", func(t *testing.T) {
		dir := newLedgerDir(t)
		dbPath := filepath.Join(dir, dbFileName)
		createRawSQLiteDB(
			t,
			dbPath,
			`PRAGMA application_id = 0`,
			`PRAGMA user_version = 1`,
			`CREATE TABLE other_app (id INTEGER PRIMARY KEY, v TEXT)`,
			`INSERT INTO other_app (id, v) VALUES (1, 'keep')`,
		)
		before := sha256File(t, dbPath)

		s, err := Open(dir)
		if !errors.Is(err, ErrIncompatibleSchema) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open foreign DB error = %v, want ErrIncompatibleSchema", err)
		}

		after := sha256File(t, dbPath)
		if before != after {
			t.Fatalf("foreign DB file mutated on rejected Open")
		}
	})
}

func TestRejectCorruptedAndMissingRecordsWithoutMisinitializing(t *testing.T) {
	t.Run("zero_byte_db", func(t *testing.T) {
		dir := newLedgerDir(t)
		dbPath := filepath.Join(dir, dbFileName)
		if err := os.WriteFile(dbPath, nil, 0o600); err != nil {
			t.Fatalf("write empty db: %v", err)
		}
		if s, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open zero-byte db = %v, want ErrCorrupted", err)
		}
		info, err := os.Stat(dbPath)
		if err != nil || info.Size() != 0 {
			t.Fatalf("zero-byte db modified or missing: size=%d err=%v", info.Size(), err)
		}
	})

	t.Run("garbage_db", func(t *testing.T) {
		dir := newLedgerDir(t)
		dbPath := filepath.Join(dir, dbFileName)
		if err := os.WriteFile(dbPath, []byte("not a sqlite database at all"), 0o600); err != nil {
			t.Fatalf("write garbage db: %v", err)
		}
		if s, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open garbage db = %v, want ErrCorrupted", err)
		}
	})

	t.Run("deleted_db_after_init", func(t *testing.T) {
		dir := newLedgerDir(t)
		s, err := Open(dir)
		if err != nil {
			t.Fatalf("Open initial: %v", err)
		}
		if err := s.Save([]byte(`{"x":1}`)); err != nil {
			t.Fatalf("Save: %v", err)
		}
		if err := s.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if err := os.Remove(filepath.Join(dir, dbFileName)); err != nil {
			t.Fatalf("remove db: %v", err)
		}

		if s2, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s2 != nil {
				_ = s2.Close()
			}
			t.Fatalf("Open after db deleted = %v, want ErrCorrupted", err)
		}
		if _, err := os.Lstat(filepath.Join(dir, dbFileName)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("ledger.db must not be recreated after loss, stat err = %v", err)
		}
	})

	t.Run("orphaned_wal_or_shm", func(t *testing.T) {
		for _, suffix := range []string{walFileName, shmFileName} {
			dir := newLedgerDir(t)
			if err := os.WriteFile(filepath.Join(dir, suffix), []byte("orphan"), 0o600); err != nil {
				t.Fatalf("write %s: %v", suffix, err)
			}
			if s, err := Open(dir); !errors.Is(err, ErrCorrupted) {
				if s != nil {
					_ = s.Close()
				}
				t.Fatalf("Open with orphaned %s = %v, want ErrCorrupted", suffix, err)
			}
		}
	})

	t.Run("missing_singleton_row", func(t *testing.T) {
		dir := newLedgerDir(t)
		s, err := Open(dir)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		if _, err := s.conn.ExecContext(context.Background(), `DELETE FROM control_snapshot`); err != nil {
			t.Fatalf("delete row: %v", err)
		}
		if err := s.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}

		if s2, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s2 != nil {
				_ = s2.Close()
			}
			t.Fatalf("Open with missing row = %v, want ErrCorrupted", err)
		}
	})

	t.Run("corrupted_payload_bytes", func(t *testing.T) {
		dir := newLedgerDir(t)
		s, err := Open(dir)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		if _, err := s.conn.ExecContext(context.Background(), `UPDATE control_snapshot SET has_snapshot = 1, revision = 1, payload = X'7B626164' WHERE id = 1`); err != nil {
			t.Fatalf("corrupt payload: %v", err)
		}
		if err := s.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}

		if s2, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s2 != nil {
				_ = s2.Close()
			}
			t.Fatalf("Open with corrupt payload = %v, want ErrCorrupted", err)
		}
	})

	t.Run("dropped_control_snapshot_table", func(t *testing.T) {
		dir := newLedgerDir(t)
		s, err := Open(dir)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		if _, err := s.conn.ExecContext(context.Background(), `DROP TABLE control_snapshot`); err != nil {
			t.Fatalf("drop table: %v", err)
		}
		if err := s.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}

		if s2, err := Open(dir); !errors.Is(err, ErrCorrupted) {
			if s2 != nil {
				_ = s2.Close()
			}
			t.Fatalf("Open with dropped table = %v, want ErrCorrupted", err)
		}
	})
}

func TestDirAndFileSecurityChecks(t *testing.T) {
	t.Run("invalid_paths", func(t *testing.T) {
		for _, p := range []string{"", "relative/dir", "/tmp/../tmp/foo"} {
			if s, err := Open(p); !errors.Is(err, ErrUnsafeDir) {
				if s != nil {
					_ = s.Close()
				}
				t.Fatalf("Open(%q) = %v, want ErrUnsafeDir", p, err)
			}
		}
	})

	t.Run("symlink_dir", func(t *testing.T) {
		base := t.TempDir()
		realDir := filepath.Join(base, "real")
		if err := os.Mkdir(realDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		linkDir := filepath.Join(base, "link")
		if err := os.Symlink(realDir, linkDir); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if s, err := Open(linkDir); !errors.Is(err, ErrUnsafeDir) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open symlink dir = %v, want ErrUnsafeDir", err)
		}
	})

	t.Run("symlink_ancestor", func(t *testing.T) {
		base := t.TempDir()
		realParent := filepath.Join(base, "realparent")
		if err := os.Mkdir(realParent, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		linkParent := filepath.Join(base, "linkparent")
		if err := os.Symlink(realParent, linkParent); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		target := filepath.Join(linkParent, "sub")
		if s, err := Open(target); !errors.Is(err, ErrUnsafeDir) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open symlink ancestor = %v, want ErrUnsafeDir", err)
		}
	})

	t.Run("dir_is_regular_file", func(t *testing.T) {
		f := filepath.Join(t.TempDir(), "notadir")
		if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
			t.Fatalf("write file: %v", err)
		}
		if s, err := Open(f); !errors.Is(err, ErrUnsafeDir) {
			if s != nil {
				_ = s.Close()
			}
			t.Fatalf("Open file-as-dir = %v, want ErrUnsafeDir", err)
		}
	})

	t.Run("unsafe_dir_permissions", func(t *testing.T) {
		for _, perm := range []os.FileMode{0o755, 0o770} {
			dir := filepath.Join(t.TempDir(), fmt.Sprintf("perm-%o", perm))
			if err := os.Mkdir(dir, perm); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			if err := os.Chmod(dir, perm); err != nil {
				t.Fatalf("chmod: %v", err)
			}
			if s, err := Open(dir); !errors.Is(err, ErrUnsafeDir) {
				if s != nil {
					_ = s.Close()
				}
				t.Fatalf("Open dir perm %o = %v, want ErrUnsafeDir", perm, err)
			}
		}
	})

	t.Run("symlink_ledger_files", func(t *testing.T) {
		for _, name := range []string{lockFileName, dbFileName, walFileName} {
			dir := newLedgerDir(t)
			outside := filepath.Join(t.TempDir(), "outside")
			if err := os.WriteFile(outside, []byte("x"), 0o600); err != nil {
				t.Fatalf("write outside: %v", err)
			}
			if err := os.Symlink(outside, filepath.Join(dir, name)); err != nil {
				t.Fatalf("symlink %s: %v", name, err)
			}
			if s, err := Open(dir); !errors.Is(err, ErrUnsafeDir) {
				if s != nil {
					_ = s.Close()
				}
				t.Fatalf("Open symlink %s = %v, want ErrUnsafeDir", name, err)
			}
		}
	})

	t.Run("hardlink_ledger_files", func(t *testing.T) {
		for _, name := range []string{lockFileName, dbFileName} {
			dir := newLedgerDir(t)
			s, err := Open(dir)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if err := s.Close(); err != nil {
				t.Fatalf("Close: %v", err)
			}
			hardlink := filepath.Join(t.TempDir(), "extra-"+name)
			if err := os.Link(filepath.Join(dir, name), hardlink); err != nil {
				t.Fatalf("hardlink %s: %v", name, err)
			}
			if s2, err := Open(dir); !errors.Is(err, ErrUnsafeDir) {
				if s2 != nil {
					_ = s2.Close()
				}
				t.Fatalf("Open hardlinked %s = %v, want ErrUnsafeDir", name, err)
			}
		}
	})

	t.Run("unsafe_file_permissions", func(t *testing.T) {
		for _, name := range []string{lockFileName, dbFileName} {
			dir := newLedgerDir(t)
			s, err := Open(dir)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if err := s.Close(); err != nil {
				t.Fatalf("Close: %v", err)
			}
			if err := os.Chmod(filepath.Join(dir, name), 0o644); err != nil {
				t.Fatalf("chmod %s: %v", name, err)
			}
			if s2, err := Open(dir); !errors.Is(err, ErrUnsafeDir) {
				if s2 != nil {
					_ = s2.Close()
				}
				t.Fatalf("Open 0644 %s = %v, want ErrUnsafeDir", name, err)
			}
		}
	})
}

func TestClosedStoreAndSaveFailureDiagnostics(t *testing.T) {
	dir := newLedgerDir(t)
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err := s.Load(); !errors.Is(err, ErrClosed) {
		t.Fatalf("Load after Close = %v, want ErrClosed", err)
	}
	if err := s.Save([]byte(`{"a":1}`)); !errors.Is(err, ErrClosed) {
		t.Fatalf("Save after Close = %v, want ErrClosed", err)
	}

	// Verify diagnostic Save failure when singleton row is missing.
	dir2 := newLedgerDir(t)
	s2, err := Open(dir2)
	if err != nil {
		t.Fatalf("Open dir2: %v", err)
	}
	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close: %v", err)
		}
	}()

	if _, err := s2.conn.ExecContext(context.Background(), `DELETE FROM control_snapshot`); err != nil {
		t.Fatalf("delete singleton row: %v", err)
	}
	err = s2.Save([]byte(`{"a":1}`))
	if !errors.Is(err, ErrCorrupted) {
		t.Fatalf("Save with missing singleton row = %v, want ErrCorrupted", err)
	}
	if !strings.Contains(err.Error(), "row") {
		t.Fatalf("Save error %q lacks diagnostic context", err.Error())
	}
}
