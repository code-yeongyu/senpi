"""The program a PATH lookup finds, judged before the spawn and pinned for it (senpi#6592 class 1).

A bare program name (`posix_spawnp`, `os.exec*p*`/`os.spawn*p*`, Popen without a directory in its program, the shell
Popen names, `pty.spawn`) is looked up on a PATH the cell controls: `os.environ`, or the environment it passes. The
layer looks it up once, the way the primitive would, and the original receives that absolute path, so nothing is looked
up again after the check. The host keeps seeing the name the cell wrote while that name finds the same file on the
kernel's own PATH (captured at install); when the cell's PATH finds another file, the host judges that file's path.

Windows Popen (senpi#8370) hands the program to CreateProcess, which searches for a bare name itself: the interpreter's
directory, the working directory (unless NoDefaultCurrentDirectoryInExePath is set), the system directories, then the
kernel's own PATH (os.environ, never the environment passed to the child). The layer searches that order once, trying
the PATHEXT extensions when the name has none, and pins Popen's `executable` to the path found, so CreateProcess runs
it without searching again. A batch file is refused: CreateProcess runs it through cmd.exe, which looks the command
line's first word up again.
"""
import errno
import os
import re

_ENOENT = errno.ENOENT
_X_OK = os.X_OK
_access = os.access
_DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD"
_BATCH_SUFFIXES = (".bat", ".cmd")
_WINDOWS_SEPARATORS = ("\\", "/", ":")
# A command line's program, as CreateProcess reads it: quoted or bare, then nothing or whitespace and the arguments.
# The same grammar as the prelude's bare-shell resolution (senpi#3990).
_COMMAND_LINE_HEAD = re.compile(r'\s*(?:"([^"]*)"|([^\s"]+))((?:\s.*)?)', re.DOTALL)


def create_program_lookup(get_exec_path, fsdecode, join_path, isabs, isfile, separators, getcwd):
    trusted_path = tuple(get_exec_path(None))

    def locate(name, directories, base):
        for directory in directories:
            candidate = join_path(fsdecode(directory), name)
            if not isabs(candidate):
                candidate = join_path(base, candidate)
            if isfile(candidate) and _access(candidate, _X_OK):
                return candidate
        return None

    def lookup(program, environment, cwd=None):
        """
        `program` and `environment` are exact values (exact_arguments.py); `cwd` is where the child resolves a relative
        PATH entry. Returns (the path to run, the name to check), or (program, program) when nothing is looked up.
        """
        name = fsdecode(program)
        if any(separator in name for separator in separators):
            return program, program
        base = getcwd() if cwd is None else join_path(getcwd(), fsdecode(cwd))
        found = locate(name, get_exec_path(environment), base)
        if found is None:
            raise FileNotFoundError(_ENOENT, "No such file or directory", name)
        return found, program if locate(name, trusted_path, base) == found else found

    return lookup


def create_windows_program_lookup(get_exec_path, environment_get, fsdecode, join_path, isabs, isfile, splitext, getcwd,
                                  application_directory, system_root):
    """
    `application_directory` and `system_root` are read at install. Returns lookup(program) -> (the path to run, the name
    to check), or (program, program) when the program names a directory and CreateProcess searches nothing.
    """
    system_directories = ((join_path(system_root, "System32"), join_path(system_root, "System"), system_root)
                          if system_root else ())

    def search():
        extensions = (environment_get("PATHEXT") or _DEFAULT_PATHEXT).split(";")
        return (tuple(get_exec_path(None)), tuple(extension.strip() for extension in extensions),
                environment_get("NoDefaultCurrentDirectoryInExePath") is None)

    trusted = search()

    def locate(name, settings, base):
        path, extensions, current = settings
        names = (name,) if splitext(name)[1] else tuple(name + extension for extension in extensions
                                                        if extension.startswith("."))
        directories = (application_directory, *((base,) if current else ()), *system_directories,
                       *(fsdecode(directory) for directory in path))
        for directory in directories:
            for candidate in names:
                candidate = join_path(directory, candidate)
                if not isabs(candidate):
                    candidate = join_path(base, candidate)
                if isfile(candidate):
                    return candidate
        return None

    def lookup(program):
        name = fsdecode(program)
        if any(separator in name for separator in _WINDOWS_SEPARATORS):
            return program, program
        base = getcwd()
        found = locate(name, search(), base)
        if found is None:
            raise FileNotFoundError(_ENOENT, "No such file or directory", name)
        return found, program if locate(name, trusted, base) == found else found

    return lookup


def create_windows_popen_program(lookup, fsdecode, refuse):
    """
    Pins the program Windows Popen runs (`bound` holds its exact arguments) and returns the executable the host is
    shown, or None to show the command as the cell wrote it.
    """
    def refuse_batch(path):
        if fsdecode(path).rstrip(". ").lower().endswith(_BATCH_SUFFIXES):
            refuse("unsupported shell")

    def program_of(bound):
        executable, args = bound["executable"], bound["args"]
        if executable is not None:
            # CreateProcess runs a given executable as named; it searches nothing for it.
            refuse_batch(executable)
            return executable
        if bound["shell"]:
            return None
        rest = None
        if isinstance(args, str):
            head = _COMMAND_LINE_HEAD.fullmatch(args)
            if head is None:
                refuse("ambiguous command line")
            quoted, bare, rest = head.groups()
            program = bare if quoted is None else quoted
        elif isinstance(args, bytes):
            program = args
        elif args:
            program = args[0]
        else:
            return None
        found, checked = lookup(program)
        refuse_batch(found)
        bound["executable"] = found
        if checked is program:
            return None
        if rest is None:
            return found
        return (f'"{found}"' if " " in found or "\t" in found else found) + rest

    return program_of
