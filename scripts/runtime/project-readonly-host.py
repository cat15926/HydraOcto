#!/usr/bin/env python3
"""FD-anchored, read-only project source for one trusted runner lease.

No project writes, marker files, path-based root reopen, or model execution.
SQLite rollback databases get a dedicated POSIX-lock keeper per inode. Its
descriptor is never opened/closed by another operation in that keeper process.
"""
import base64
from contextlib import contextmanager
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys

PROTOCOL = "project-fs-ro-v1"
READ_LIMIT = 65536
HANDLE_LIMIT = 256
ENTRY_LIMIT = 4096
SQLITE_LIMIT = 16
FRAME_LIMIT = 131072
REQUEST_LIMIT = 65536
PATH_LIMIT = 4096
SAFE_INTEGER = 9007199254740991
SQLITE_MAGIC = b"SQLite format 3\x00"
SQLITE_LOCK_START = 0x40000000
SQLITE_LOCK_BYTES = 512  # PENDING, RESERVED, and the 510-byte SHARED region.
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class Rejected(Exception):
    def __init__(self, number, code):
        self.number, self.code = number, code


class StopRequested(BaseException):
    pass


def emit(value):
    sys.stdout.write(json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def reject(number, code):
    raise Rejected(number, code)


def error_payload(number, code):
    # POSIX errno numbers differ between macOS and Linux; only the fixed name
    # crosses the semantic boundary. Never serialize an exception's text.
    return {"errno": number, "name": errno.errorcode.get(number, "EIO"), "code": code}


def identity(info):
    return (info.st_dev, info.st_ino)


def version(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def file_kind(info, device):
    if info.st_dev != device:
        return "unsupported"
    if stat.S_ISDIR(info.st_mode):
        return "directory"
    if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
        return "file"
    return "unsupported"


def attributes(info, device):
    kind = file_kind(info, device)
    if kind == "unsupported":
        reject(errno.EACCES, "unsupported_entry")
    if info.st_size < 0 or info.st_size > SAFE_INTEGER:
        reject(errno.EOVERFLOW, "file_size")
    mode = (stat.S_IFDIR | 0o555) if kind == "directory" else (stat.S_IFREG | 0o444 | (info.st_mode & 0o111))
    return {"kind": kind, "device": str(info.st_dev), "inode": str(info.st_ino),
            "mode": mode, "nlink": info.st_nlink, "size": info.st_size,
            "mtimeNs": str(info.st_mtime_ns), "ctimeNs": str(info.st_ctime_ns)}


def path_parts(value):
    if not isinstance(value, str) or len(value.encode("utf-8", "strict")) > PATH_LIMIT:
        reject(errno.EINVAL, "invalid_path")
    if value == "":
        return []
    if value.startswith("/") or "\\" in value or any(ord(c) < 32 or ord(c) == 127 for c in value):
        reject(errno.EINVAL, "invalid_path")
    parts = value.split("/")
    if any(p in ("", ".", "..") for p in parts) or len(parts) > 128:
        reject(errno.EINVAL, "invalid_path")
    return parts


def sqlite_sidecar(name):
    return name.endswith(("-wal", "-shm", "-journal"))


def lock_keeper(fd):
    """Only this process owns its SQLite record locks; ordinary helper closes cannot release them."""
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM, signal.SIGINT})
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            reject(errno.EACCES, "unsupported_entry")
        try:
            fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB, SQLITE_LOCK_BYTES, SQLITE_LOCK_START, os.SEEK_SET)
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EAGAIN):
                reject(errno.EBUSY, "sqlite_writer_active")
            reject(errno.EOPNOTSUPP, "sqlite_lock_unavailable")
        emit({"type": "locked", "device": str(info.st_dev), "inode": str(info.st_ino)})
        # Parent owns the only write end. EOF also releases the lock on crash.
        sys.stdin.buffer.readline(32)
        return 0
    except Rejected as error:
        emit({"error": error_payload(error.number, error.code)})
        return 2
    finally:
        os.close(fd)


class ReadOnlyProject:
    def __init__(self, root, device, inode):
        self.root = os.open(root, DIRECTORY)
        if identity(os.fstat(self.root)) != (device, inode):
            os.close(self.root)
            reject(errno.ESTALE, "root_identity_changed")
        self.device = device
        self.handles = {}
        self.keepers = {}
        self.next_handle = 0
        self.closed = False
        self.cleanup_uncertain = False

    def open_path(self, path, directory=False):
        parts = path_parts(path)
        fd = os.dup(self.root)
        try:
            for index, part in enumerate(parts):
                needs_directory = index < len(parts) - 1 or directory
                before = os.stat(part, dir_fd=fd, follow_symlinks=False)
                # SQLite's ordinary mode=ro path probes absent sidecars. Preserve
                # real ENOENT, while never opening an existing sidecar descriptor.
                if index == len(parts) - 1 and sqlite_sidecar(part):
                    reject(errno.EOPNOTSUPP, "sqlite_sidecar_unsupported")
                if before.st_dev != self.device:
                    reject(errno.EXDEV, "mount_boundary")
                if file_kind(before, self.device) == "unsupported":
                    reject(errno.EACCES, "unsupported_entry")
                if needs_directory and not stat.S_ISDIR(before.st_mode):
                    reject(errno.ENOTDIR, "not_directory")
                flags = DIRECTORY if needs_directory else FILE_READ
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
                info = os.fstat(fd)
                if info.st_dev != self.device:
                    reject(errno.EXDEV, "mount_boundary")
                if file_kind(info, self.device) == "unsupported":
                    reject(errno.EACCES, "unsupported_entry")
                if identity(info) != identity(before) or info.st_mode != before.st_mode or info.st_nlink != before.st_nlink:
                    reject(errno.ESTALE, "entry_identity_changed")
            result, fd = fd, None
            return result
        finally:
            if fd is not None:
                os.close(fd)

    def current(self, path, opened):
        """Do not serve a stale file handle as the newly named path's current content."""
        fd = self.open_path(path)
        try:
            if identity(os.fstat(fd)) != identity(opened):
                reject(errno.ESTALE, "entry_identity_changed")
        finally:
            os.close(fd)

    def stat(self, path):
        fd = self.open_path(path)
        try:
            return attributes(os.fstat(fd), self.device)
        finally:
            os.close(fd)

    def handle_stat(self, handle):
        item = self.handles.get(handle)
        if item is None:
            reject(errno.EBADF, "unknown_handle")
        return attributes(os.fstat(item["fd"]), self.device)

    def listing(self, path):
        fd = self.open_path(path, directory=True)
        try:
            before = os.fstat(fd)
            if not stat.S_ISDIR(before.st_mode):
                reject(errno.ENOTDIR, "not_directory")
            entries = []
            with os.scandir(fd) as iterator:
                for entry in iterator:
                    if len(entries) >= ENTRY_LIMIT:
                        reject(errno.EOVERFLOW, "directory_limit")
                    path_parts(entry.name)
                    info = entry.stat(follow_symlinks=False)
                    kind = "unsupported" if sqlite_sidecar(entry.name) else file_kind(info, self.device)
                    entries.append({"name": entry.name, "kind": kind})
            after = os.fstat(fd)
            if version(before) != version(after):
                reject(errno.ESTALE, "directory_changed")
            self.current(path, before)
            return {"entries": sorted(entries, key=lambda entry: entry["name"])}
        finally:
            os.close(fd)

    def discard_new_keepers(self, previous):
        # Request-local rollback owns only newly created keepers. A successful
        # earlier open owns its keeper until this entire lease ends, even if its
        # ordinary file handle has already been closed.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
        try:
            for key, keeper in list(self.keepers.items()):
                if key in previous:
                    continue
                try:
                    self.end_keeper(keeper)
                except BaseException:
                    # Keep the exact child tracked for final cleanup; never reclaim
                    # its quota or publish a normal close without exit evidence.
                    self.cleanup_uncertain = True
                else:
                    del self.keepers[key]
            if self.cleanup_uncertain:
                reject(errno.EIO, "teardown_unconfirmed")
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)

    @contextmanager
    def keeper_attempt(self):
        previous = set(self.keepers)
        try:
            yield
        except BaseException:
            self.discard_new_keepers(previous)
            raise

    def keeper(self, fd):
        info = os.fstat(fd)
        key = identity(info)
        if key in self.keepers:
            keeper = self.keepers[key]
            if keeper.poll() is not None:
                reject(errno.EIO, "sqlite_lock_lost")
            return keeper
        if len(self.keepers) >= SQLITE_LIMIT:
            reject(errno.EMFILE, "sqlite_database_limit")
        # A signal between Popen and registration must not orphan an untracked keeper.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
        try:
            keeper = subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()), "--sqlite-lock", str(fd)],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                      pass_fds=(fd,), close_fds=True, cwd="/", env={"PATH": "/usr/bin:/bin"})
            self.keepers[key] = keeper
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        try:
            readable, _, _ = select.select([keeper.stdout], [], [], 5)
            if not readable:
                reject(errno.EIO, "sqlite_lock_unavailable")
            response = json.loads(keeper.stdout.readline(1024))
            if "error" in response:
                allowed = {"sqlite_writer_active": errno.EBUSY, "sqlite_lock_unavailable": errno.EOPNOTSUPP,
                           "unsupported_entry": errno.EACCES}
                code = response["error"].get("code")
                if code not in allowed:
                    reject(errno.EIO, "sqlite_lock_unavailable")
                reject(allowed[code], code)
            if response != {"type": "locked", "device": str(info.st_dev), "inode": str(info.st_ino)} or keeper.poll() is not None:
                reject(errno.EIO, "sqlite_lock_unavailable")
            return keeper
        except BaseException:
            self.discard_new_keepers(set(self.keepers) - {key})
            raise

    def sqlite_check(self, fd, path):
        if os.pread(fd, 16, 0) != SQLITE_MAGIC:
            return False
        self.keeper(fd)
        header = os.pread(fd, 100, 0)
        if len(header) < 100 or header[:16] != SQLITE_MAGIC or header[18:20] != b"\x01\x01":
            reject(errno.EOPNOTSUPP, "sqlite_format_unsupported")
        parts = path_parts(path)
        parent = self.open_path("/".join(parts[:-1]), directory=True)
        try:
            for suffix in ("-wal", "-shm", "-journal"):
                try:
                    os.stat(parts[-1] + suffix, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                reject(errno.EOPNOTSUPP, "sqlite_sidecar_unsupported")
        finally:
            os.close(parent)
        self.current(path, os.fstat(fd))
        return True

    def opening(self, path):
        with self.keeper_attempt():
            if len(self.handles) >= HANDLE_LIMIT:
                reject(errno.EMFILE, "handle_limit")
            fd = self.open_path(path)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    reject(errno.EISDIR, "not_regular_file")
                locked = self.sqlite_check(fd, path)
                info = os.fstat(fd)
                self.current(path, info)
                metadata = attributes(info, self.device)
                # Validate the complete response before publishing a handle. Transfer
                # FD ownership atomically with respect to cancellation signals.
                mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
                try:
                    self.next_handle += 1
                    handle = str(self.next_handle)
                    self.handles[handle] = {"fd": fd, "path": path, "version": version(info), "sqlite": locked}
                    fd = None
                finally:
                    signal.pthread_sigmask(signal.SIG_SETMASK, mask)
                return {"handle": handle, "stat": metadata}
            finally:
                if fd is not None:
                    os.close(fd)

    def reading(self, handle, size, offset):
        with self.keeper_attempt():
            if type(size) is not int or not 1 <= size <= READ_LIMIT or type(offset) is not int or not 0 <= offset <= SAFE_INTEGER:
                reject(errno.EINVAL, "invalid_read")
            item = self.handles.get(handle)
            if item is None:
                reject(errno.EBADF, "unknown_handle")
            fd, path = item["fd"], item["path"]
            before = os.fstat(fd)
            self.current(path, before)
            if version(before) != item["version"]:
                reject(errno.ESTALE, "file_changed")
            # Recheck sidecars and liveness on every SQLite read, not just on open.
            locked = self.sqlite_check(fd, path)
            if locked != item["sqlite"]:
                reject(errno.ESTALE, "file_changed")
            data = os.pread(fd, size, offset)
            after = os.fstat(fd)
            if version(before) != version(after):
                reject(errno.ESTALE, "file_changed")
            self.current(path, after)
            if locked and self.keepers[identity(after)].poll() is not None:
                reject(errno.EIO, "sqlite_lock_lost")
            return {"dataBase64": base64.b64encode(data).decode("ascii"), "eof": offset + len(data) >= after.st_size}

    def close_handle(self, handle):
        item = self.handles.pop(handle, None)
        if item is None:
            reject(errno.EBADF, "unknown_handle")
        os.close(item["fd"])
        # SQLite keeper intentionally survives until the entire project lease ends.
        return {"closed": True}

    @staticmethod
    def end_keeper(keeper):
        if keeper.stdin is not None:
            keeper.stdin.close()
        try:
            keeper.wait(timeout=2)
        except subprocess.TimeoutExpired:
            keeper.terminate()
            try:
                keeper.wait(timeout=2)
            except subprocess.TimeoutExpired:
                keeper.kill()
                keeper.wait(timeout=2)
        if keeper.stdout is not None:
            keeper.stdout.close()

    def shutdown(self):
        if self.closed:
            return
        # Repeated cancellation cannot interrupt cleanup and falsely publish closed.
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        errors = []
        for keeper in self.keepers.values():
            try:
                self.end_keeper(keeper)
            except BaseException as error:
                errors.append(error)
        for item in self.handles.values():
            try:
                os.close(item["fd"])
            except OSError as error:
                errors.append(error)
        os.close(self.root)
        self.handles.clear()
        if errors or self.cleanup_uncertain:
            reject(errno.EIO, "teardown_unconfirmed")
        self.closed = True

    def request(self, message):
        if self.cleanup_uncertain:
            reject(errno.EIO, "teardown_unconfirmed")
        op = message.get("op")
        fields = {"stat": {"path"}, "list": {"path"}, "open": {"path"},
                  "read": {"handle", "size", "offset"}, "close": {"handle"}, "stop": set()}
        if op not in fields:
            reject(errno.EINVAL, "unknown_operation")
        stat_handle = op == "stat" and set(message) == {"id", "op", "handle"}
        if not stat_handle and set(message) != {"id", "op"} | fields[op]:
            reject(errno.EINVAL, "invalid_fields")
        if op in ("stat", "list", "open") and not stat_handle:
            path_parts(message["path"])
        if (op in ("read", "close") or stat_handle) and (not isinstance(message["handle"], str) or not re.fullmatch(r"[1-9][0-9]{0,9}", message["handle"])):
            reject(errno.EBADF, "unknown_handle")
        if stat_handle: return self.handle_stat(message["handle"])
        if op == "stat": return self.stat(message["path"])
        if op == "list": return self.listing(message["path"])
        if op == "open": return self.opening(message["path"])
        if op == "read": return self.reading(message["handle"], message["size"], message["offset"])
        if op == "close": return self.close_handle(message["handle"])
        self.shutdown()
        return {"stopped": True}


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--sqlite-lock":
        return lock_keeper(int(sys.argv[2]))
    if len(sys.argv) != 4:
        return 2
    project = None
    exit_code = 2
    try:
        root, device, inode = sys.argv[1:]
        if not os.path.isabs(root) or not device.isdigit() or not inode.isdigit():
            return 2
        project = ReadOnlyProject(root, int(device), int(inode))
        signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(StopRequested()))
        signal.signal(signal.SIGINT, lambda *_: (_ for _ in ()).throw(StopRequested()))
        emit({"type": "ready", "protocol": PROTOCOL, "device": device, "inode": inode,
              "limits": {"readBytes": READ_LIMIT, "handles": HANDLE_LIMIT, "entries": ENTRY_LIMIT},
              "sqlite": "locked-delete-v1"})
        seen = set()
        while True:
            line = sys.stdin.buffer.readline(FRAME_LIMIT + 1)
            if not line:
                exit_code = 0
                return 0
            if len(line) > FRAME_LIMIT or not line.endswith(b"\n"):
                return 2
            message = json.loads(line)
            if not isinstance(message, dict) or not isinstance(message.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", message["id"]):
                return 2
            key = message["id"]
            if key in seen or len(seen) >= REQUEST_LIMIT:
                emit({"id": key, "error": error_payload(errno.EPROTO, "request_identity")})
                return 2
            seen.add(key)
            try:
                result = project.request(message)
                emit({"id": key, "result": result})
                if message["op"] == "stop":
                    exit_code = 0
                    return 0
            except Rejected as error:
                emit({"id": key, "error": error_payload(error.number, error.code)})
                if error.code in ("sqlite_lock_lost", "teardown_unconfirmed"):
                    return 2
            except OSError as error:
                number = error.errno if error.errno in (errno.ENOENT, errno.ELOOP, errno.EACCES, errno.ENOTDIR, errno.EISDIR, errno.ESTALE, errno.EXDEV) else errno.EIO
                emit({"id": key, "error": error_payload(number, "source_unavailable")})
            except (UnicodeError, ValueError, TypeError):
                emit({"id": key, "error": error_payload(errno.EINVAL, "invalid_request")})
    except StopRequested:
        exit_code = 0
        return 0
    except (Rejected, OSError, UnicodeError, ValueError, TypeError, BrokenPipeError):
        return 2
    finally:
        if project is not None:
            try:
                project.shutdown()
                if exit_code == 0:
                    emit({"type": "closed", "childrenExited": True})
            except BaseException:
                raise SystemExit(2) from None


if __name__ == "__main__":
    sys.exit(main())
