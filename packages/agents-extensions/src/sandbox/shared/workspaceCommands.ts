import { MOUNTED_WORKSPACE_HELPERS } from '@openai/agents-core/sandbox/internal';
import { shellQuote } from './paths';

// A reconnected handle may have a checkpoint from before the first mount.
// Keep the ordinary TAR path available on systems without Linux procfs.
export function workspaceMountCheckCommand(
  root: string,
  knownRootMounts = '',
  observeImage = false,
): string {
  const escaped = shellQuote(
    root.replace(
      /[\\ \t\n]/gu,
      (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`,
    ),
  );
  return [
    '(',
    `cd -P ${shellQuote(root)} && test "$PWD" = ${shellQuote(root)} || exit 1`,
    `test -e /proc/self/mountinfo || exit ${knownRootMounts ? 1 : 0}`,
    'seen=0',
    'roots=""',
    `known=${shellQuote(knownRootMounts)}`,
    `remaining=${observeImage ? 1 : 0}`,
    'while IFS=" " read -r id parent device source target rest; do',
    '  seen=1',
    // Modal can mount a snapshot Image over the workspace after a clean check.
    // Only a successful mountImage can add one new root to the observed layout.
    `  if test "$target" = ${escaped}; then`,
    '    key="$id:$parent:$device"',
    '    roots="$roots $key"',
    '    case " $known " in *" $key "*) continue ;; esac',
    '    test "$remaining" = 1 || exit 1',
    '    remaining=0',
    '    continue',
    '  fi',
    `  case ${escaped}/ in "$target"/*) exit 1 ;; esac`,
    `  case "$target" in ${escaped}/*) exit 1 ;; esac`,
    'done < /proc/self/mountinfo',
    'test "$seen" = 1 || exit 1',
    observeImage ? 'printf "%s" "${roots# }"' : 'test "${roots# }" = "$known"',
    ')',
  ].join('\n');
}

export function mountedTarCommand(
  action: 'check' | 'capture' | 'restore',
  root: string,
  archive: string,
  mounts: Set<string>,
  excluded: string[],
  shared: boolean,
): string {
  const request = JSON.stringify({
    action,
    root,
    archive,
    mounts: [...mounts],
    excluded,
    shared,
  });
  return `python3 -IS -c ${shellQuote(MOUNTED_TAR)} ${shellQuote(request)}`;
}

// Do not call tarfile.extract or recursively add a pathname. Every descent,
// including a file read, must stay on the pinned workspace mount.
const MOUNTED_TAR =
  MOUNTED_WORKSPACE_HELPERS +
  String.raw`
import shutil
import tarfile

# Preserve the link itself and any intermediate links needed to reach a
# declared attachment. Resolve components only inside the pinned workspace.
def retain_mount_links(path):
    pending = path.split("/")[::-1]
    names = []
    parents = [workspace]
    hops = 0
    with ExitStack() as stack:
        while pending:
            name = pending.pop()
            if name in ("", "."):
                continue
            if name == "..":
                if not names:
                    return
                names.pop()
                parents.pop()
                continue
            current = "/".join(names + [name])
            try:
                target = os.readlink(name, dir_fd=parents[-1])
            except FileNotFoundError:
                return
            except OSError as error:
                if error.errno != errno.EINVAL:
                    raise
                if not pending:
                    return
                parents.append(stack.enter_context(directory(parents[-1], name)))
                names.append(name)
                retained_parents.add(current)
                continue
            links.add(current)
            hops += 1
            if hops > 64:
                raise RuntimeError("Too many workspace links")
            if target.startswith("/"):
                if target != root and not target.startswith(root + "/"):
                    return
                names = []
                parents = [workspace]
                target = target[len(root):]
            pending.extend(reversed(target.split("/")))

def capture(fd, prefix):
    for name in os.listdir(fd):
        path = prefix + name
        if path in excluded or path in links:
            continue
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        member = tarfile.TarInfo("./" + path)
        member.mode = stat.S_IMODE(info.st_mode)
        member.mtime = int(info.st_mtime)
        if stat.S_ISDIR(info.st_mode):
            with directory(fd, name) as child:
                member.type = tarfile.DIRTYPE
                tar.addfile(member)
                yield capture(child, path + "/")
        elif stat.S_ISLNK(info.st_mode):
            member.type = tarfile.SYMTYPE
            member.linkname = os.readlink(name, dir_fd=fd)
            tar.addfile(member)
        elif stat.S_ISREG(info.st_mode):
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(name, flags, dir_fd=fd), "rb") as data:
                current = os.fstat(data.fileno())
                if mount_id(data.fileno()) != workspace_id or not stat.S_ISREG(current.st_mode):
                    raise RuntimeError("Unexpected file mount or type")
                member.size = current.st_size
                tar.addfile(member, data)
        else:
            raise RuntimeError("Unsupported workspace entry")

def destination(member):
    parts = [part for part in member.name.split("/") if part not in ("", ".")]
    if member.name.startswith("/") or ".." in parts or (not parts and not member.isdir()):
        raise RuntimeError("Invalid destination")
    if not (member.isdir() or member.isreg() or member.issym()):
        raise RuntimeError("Invalid member")
    path = "/".join(parts)
    if (any(path == m or path.startswith(m + "/") for m in excluded | links) or
            (path in retained_parents and not member.isdir())):
        raise RuntimeError("Protected destination")
    return parts

def install(member, parts, metadata=False):
    with ExitStack() as stack:
        parent = workspace
        for name in (parts if member.isdir() else parts[:-1]):
            parent = stack.enter_context(directory(parent, name, create=not metadata))
        if member.issym():
            os.symlink(member.linkname, parts[-1], dir_fd=parent)
            return
        if not member.isdir():
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            parent = os.open(parts[-1], flags, 0o600, dir_fd=parent)
            out = stack.enter_context(os.fdopen(parent, "wb"))
            with tar.extractfile(member) as data:
                shutil.copyfileobj(data, out)
            out.flush()
        elif not metadata or not parts or "/".join(parts) in retained_parents:
            return
        os.fchmod(parent, member.mode & 0o1777)
        os.utime(parent, (member.mtime, member.mtime))

request = json.loads(sys.argv[1])
root = request["root"]
mounts = set(request["mounts"])
excluded = set(request["excluded"])
archive = request["archive"]
action = request["action"]
workspace = os.open(root, DIRECTORY)
workspace_id = mount_id(workspace)
if os.readlink("/proc/self/fd/%d" % workspace) != root:
    raise RuntimeError("Redirected workspace")
check_layout("/" if request["shared"] else None)
links = set()
retained_parents = set()
for path in mounts:
    retain_mount_links(path)
if action == "capture":
    os.umask(0o077)
    # Detached restores also understand PAX linkpath records for long symlink targets.
    with tarfile.open(archive, "x:", format=tarfile.PAX_FORMAT, encoding="utf-8", errors="strict") as tar:
        walk(capture(workspace, ""))
elif action == "restore":
    with tarfile.open(archive, "r:", encoding="utf-8", errors="strict") as tar:
        entries = [(member, destination(member)) for member in tar]
        check_layout("/" if request["shared"] else None)
        mounts.update(links)
        walk(clear_directory(workspace, "", retained_parents))
        for member, parts in entries:
            install(member, parts)
        for member, parts in sorted(entries, key=lambda item: -len(item[1])):
            if member.isdir():
                install(member, parts, metadata=True)
`;
