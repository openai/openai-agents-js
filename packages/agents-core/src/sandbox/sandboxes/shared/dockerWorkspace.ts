import { MOUNTED_WORKSPACE_HELPERS } from '../../shared/mountedWorkspace';

export const RESTORE_MOUNTED_WORKSPACE =
  MOUNTED_WORKSPACE_HELPERS +
  String.raw`
import base64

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
check_layout(root)
walk(clear_directory(workspace, ""))
for path in request["directories"]:
    install(path)
for path, content in request["files"]:
    install(path, content)
`;
