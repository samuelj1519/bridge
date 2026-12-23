package ledger

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

const (
	lockFileName              = "ledger.lock"
	dbFileName                = "ledger.db"
	walFileName               = "ledger.db-wal"
	shmFileName               = "ledger.db-shm"
	lockInitMarker            = "bridge-ledger-v1\n"
	partitionedLockInitMarker = "bridge-ledger-v2\n"
)

func validateAndPrepareDir(dir string) (string, error) {
	if dir == "" {
		return "", fmt.Errorf("%w: empty directory path", ErrUnsafeDir)
	}
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("%w: directory path %q must be absolute", ErrUnsafeDir, dir)
	}
	for _, seg := range strings.Split(dir, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: directory path %q must not contain '..'", ErrUnsafeDir, dir)
		}
	}

	cleanDir := filepath.Clean(dir)
	if cleanDir == "/" {
		return "", fmt.Errorf("%w: root directory cannot be used", ErrUnsafeDir)
	}

	parts := strings.Split(strings.TrimPrefix(cleanDir, "/"), "/")
	cur := "/"
	for i, part := range parts {
		if part == "" {
			continue
		}
		if cur == "/" {
			cur = "/" + part
		} else {
			cur = cur + "/" + part
		}
		isTarget := i == len(parts)-1

		info, err := os.Lstat(cur)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return "", fmt.Errorf("%w: stat %s: %v", ErrUnsafeDir, cur, err)
			}
			if err := os.Mkdir(cur, 0o700); err != nil {
				return "", fmt.Errorf("%w: create directory %s: %v", ErrUnsafeDir, cur, err)
			}
			continue
		}

		if info.Mode()&os.ModeSymlink != 0 {
			if isTarget || !isAllowedSystemSymlink(cur, info) {
				return "", fmt.Errorf("%w: symlink not allowed at %s", ErrUnsafeDir, cur)
			}
			continue
		}

		if !info.IsDir() {
			return "", fmt.Errorf("%w: %s is not a directory", ErrUnsafeDir, cur)
		}
	}

	if err := verifyDirStrict(cleanDir); err != nil {
		return "", err
	}
	return cleanDir, nil
}

func isAllowedSystemSymlink(path string, info os.FileInfo) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != 0 {
		return false
	}
	target, err := os.Readlink(path)
	if err != nil {
		return false
	}
	return (path == "/var" && target == "private/var") || (path == "/tmp" && target == "private/tmp")
}

func verifyDirStrict(cleanDir string) error {
	fd, err := syscall.Open(cleanDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("%w: open directory %s: %v", ErrUnsafeDir, cleanDir, err)
	}
	defer func() { _ = syscall.Close(fd) }()

	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return fmt.Errorf("%w: fstat directory %s: %v", ErrUnsafeDir, cleanDir, err)
	}
	if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return fmt.Errorf("%w: %s is not a directory", ErrUnsafeDir, cleanDir)
	}
	if st.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%w: directory %s uid=%d does not match euid=%d", ErrUnsafeDir, cleanDir, st.Uid, os.Geteuid())
	}
	if perm := st.Mode & 0o7777; perm != 0o700 {
		return fmt.Errorf("%w: directory %s permissions %#o must be 0700", ErrUnsafeDir, cleanDir, perm)
	}
	return nil
}

func acquireDirLock(dir string) (*os.File, error) {
	lockPath := filepath.Join(dir, lockFileName)
	fd, err := syscall.Open(lockPath, syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM) {
			return nil, fmt.Errorf("%w: open lock %s: %v", ErrUnsafeDir, lockPath, err)
		}
		return nil, fmt.Errorf("%w: open lock %s: %v", ErrUnsafeDir, lockPath, err)
	}

	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		_ = syscall.Close(fd)
		return nil, fmt.Errorf("%w: fstat lock %s: %v", ErrUnsafeDir, lockPath, err)
	}
	if err := checkStatRegularPrivate(lockPath, &st); err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}

	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = syscall.Close(fd)
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, fmt.Errorf("%w: %s", ErrLocked, lockPath)
		}
		return nil, fmt.Errorf("flock %s: %w", lockPath, err)
	}

	return os.NewFile(uintptr(fd), lockPath), nil
}

func checkLedgerFile(path string) (exists bool, size int64, err error) {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, 0, nil
		}
		return false, 0, fmt.Errorf("%w: lstat %s: %v", ErrUnsafeDir, path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, 0, fmt.Errorf("%w: symlink not allowed at %s", ErrUnsafeDir, path)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false, 0, fmt.Errorf("%w: missing stat metadata for %s", ErrUnsafeDir, path)
	}
	if err := checkStatRegularPrivate(path, st); err != nil {
		return false, 0, err
	}
	return true, info.Size(), nil
}

func checkStatRegularPrivate(path string, st *syscall.Stat_t) error {
	if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return fmt.Errorf("%w: %s is not a regular file", ErrUnsafeDir, path)
	}
	if st.Nlink != 1 {
		return fmt.Errorf("%w: %s has link count %d, want 1", ErrUnsafeDir, path, st.Nlink)
	}
	if st.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%w: %s uid=%d does not match euid=%d", ErrUnsafeDir, path, st.Uid, os.Geteuid())
	}
	if st.Mode&0o7077 != 0 {
		return fmt.Errorf("%w: %s permissions %#o expose group/other/special bits", ErrUnsafeDir, path, st.Mode&0o7777)
	}
	return nil
}

func ensureFilePrivate(path string) error {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return fmt.Errorf("%w: open %s: %v", ErrUnsafeDir, path, err)
	}
	defer func() { _ = syscall.Close(fd) }()

	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return fmt.Errorf("%w: fstat %s: %v", ErrUnsafeDir, path, err)
	}
	if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return fmt.Errorf("%w: %s is not a regular file", ErrUnsafeDir, path)
	}
	if st.Nlink != 1 {
		return fmt.Errorf("%w: %s has link count %d, want 1", ErrUnsafeDir, path, st.Nlink)
	}
	if st.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%w: %s uid=%d does not match euid=%d", ErrUnsafeDir, path, st.Uid, os.Geteuid())
	}
	if st.Mode&0o7777 != 0o600 {
		if err := syscall.Fchmod(fd, 0o600); err != nil {
			return fmt.Errorf("%w: chmod %s to 0600: %v", ErrUnsafeDir, path, err)
		}
	}
	return nil
}

func readLockMarker(lockFile *os.File) (string, error) {
	if _, err := lockFile.Seek(0, io.SeekStart); err != nil {
		return "", fmt.Errorf("seek lock file: %w", err)
	}
	data, err := io.ReadAll(io.LimitReader(lockFile, 128))
	if err != nil {
		return "", fmt.Errorf("read lock file: %w", err)
	}
	return string(data), nil
}

func markLockInitializedWith(lockFile *os.File, marker string) error {
	if err := lockFile.Truncate(0); err != nil {
		return fmt.Errorf("truncate lock file: %w", err)
	}
	if _, err := lockFile.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("seek lock file: %w", err)
	}
	if _, err := lockFile.WriteString(marker); err != nil {
		return fmt.Errorf("write lock marker: %w", err)
	}
	if err := lockFile.Sync(); err != nil {
		return fmt.Errorf("sync lock file: %w", err)
	}
	return nil
}

func syncDir(dir string) error {
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open dir for sync %s: %w", dir, err)
	}
	defer func() { _ = syscall.Close(fd) }()
	if err := syscall.Fsync(fd); err != nil {
		return fmt.Errorf("fsync dir %s: %w", dir, err)
	}
	return nil
}
