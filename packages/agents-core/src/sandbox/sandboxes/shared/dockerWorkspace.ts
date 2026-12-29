// Run inside the container. A bind can share the workspace device number, and
// renaming an ancestor can move it between the initial check and any operation.
// Pin each directory before checking its mount ID and use only single components
// relative to that descriptor for both removal and installation.
export const RESTORE_MOUNTED_WORKSPACE = String.raw`
import base64
import errno
import json
import os
import stat
import sys
from contextlib import contextmanager, ExitStack

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def mount_id(fd):
    with open("/proc/self/fdinfo/%d" % fd, "rb") as info:
        for line in info:
            if line.startswith(b"mnt_id:"):
                return int(line.split()[1])
    raise RuntimeError("Missing mount ID")

def mount_path(path):
    return (os.fsencode(path)
            .replace(b"\\", b"\\134").replace(b" ", b"\\040")
            .replace(b"\t", b"\\011").replace(b"\n", b"\\012"))

def check_layout():
    # Reject an already moved mount before changing ordinary siblings.
    workspace = mount_path(root)
    allowed = {mount_path(root + "/" + path) for path in mounts}
    found = False
    with open("/proc/self/mountinfo", "rb") as table:
        for line in table:
            fields = line.split(b" ", 5)
            target = fields[4]
            if int(fields[0]) == workspace_id:
                found = target == workspace
            if target.startswith(workspace + b"/") and not any(
                target == path or target.startswith(path + b"/") for path in allowed
            ):
                raise RuntimeError("Unexpected workspace mount")
    if not found:
        raise RuntimeError("Workspace mount changed")

@contextmanager
def directory(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, dir_fd=parent)
        except FileExistsError:
            pass
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    try:
        if mount_id(fd) != workspace_id:
            raise RuntimeError("Workspace mount changed")
        yield fd
    finally:
        os.close(fd)

def clear_directory(fd, prefix):
    for name in os.listdir(fd):
        path = prefix + name
        if path in mounts:
            continue
        if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
            keep = any(m.startswith(path + "/") for m in mounts)
            if not keep:
                # An empty directory can be removed without reading it.
                try:
                    os.rmdir(name, dir_fd=fd)
                    continue
                except OSError as error:
                    if error.errno != errno.ENOTEMPTY:
                        raise
            with directory(fd, name) as child:
                yield clear_directory(child, path + "/")
            if not keep:
                os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)

def install(parts, content=None):
    with ExitStack() as stack:
        parent = workspace
        directories = parts if content is None else parts[:-1]
        for name in directories:
            parent = stack.enter_context(directory(parent, name, create=True))
        if content is not None:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            fd = os.open(parts[-1], flags, 0o666, dir_fd=parent)
            with os.fdopen(fd, "wb") as out:
                out.write(base64.b64decode(content))

request = json.load(sys.stdin.buffer)
root = request["root"]
mounts = set(request["mounts"])
os.umask(request["mask"] | os.umask(0))
workspace = os.open(root, DIRECTORY)
workspace_id = mount_id(workspace)
check_layout()
# Resume each parent after its children without hitting Python's recursion limit.
pending = [clear_directory(workspace, "")]
while pending:
    child = next(pending[-1], None)
    if child is None:
        pending.pop()
    else:
        pending.append(child)
for path in request["directories"]:
    install(path)
for path, content in request["files"]:
    install(path, content)
`;
