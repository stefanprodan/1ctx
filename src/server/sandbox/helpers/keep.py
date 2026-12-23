# What the push, walk and pull helpers begin with, run as
#   python3 -I -S -c <this and the helper> <proc> <keep pid> <keep start time> ...
# A restarted container keeps its name and its phase, but its tmpfs
# trees are empty: nothing read there is the workload's delete and
# nothing pushed there completes a tree. The keep-alive's start time
# tells it from the one the server knows, and one check holds for the
# whole helper, since a restart ends every process of the container. A
# mismatch prints nothing and exits 75, which the server reads before
# any output.
import sys


def kept(proc, pid, born):
    try:
        with open("%s/%s/stat" % (proc, pid), "rb") as f:
            # field 22, counted after the last ), since the name before
            # it may hold ) and spaces
            return f.read().rpartition(b")")[2].split()[19] == born.encode("ascii")
    except (OSError, IndexError):
        return False


if not kept(*sys.argv[1:4]):
    sys.exit(75)
del sys.argv[1:4]
