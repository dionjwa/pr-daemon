#!/usr/bin/env python3
"""Run a command in a pseudo-terminal, for the web terminal (src/terminal/).

Node has no PTY without a native module, so this helper owns it:
  stdin  -> the terminal's input
  stdout <- the terminal's output
  fd 3   -> control lines, "<rows> <cols>\n" to resize
When stdin closes (pr-daemon stopped or died), the shell gets SIGHUP and this exits.
Usage: pty_helper.py <rows> <cols> <command> [args...]
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def hang_up(pid, master):
    """pr-daemon is gone: hang up like a closed terminal window, then make sure."""
    os.close(master)
    for sig in (signal.SIGHUP, signal.SIGCONT):
        try:
            os.killpg(pid, sig)
        except OSError:
            pass
    for _ in range(30):
        if os.waitpid(pid, os.WNOHANG)[0]:
            return
        time.sleep(0.1)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def main():
    rows, cols, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(argv[0], argv)
        finally:
            os._exit(127)
    set_size(master, rows, cols)

    for fd in (0, 1, 3, master):
        fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) | os.O_NONBLOCK)

    to_pty, to_out, ctl = b"", b"", b""
    ctl_open = True
    while True:
        r = [master] if len(to_out) < 1 << 20 else []
        if len(to_pty) < 1 << 20:
            r.append(0)
        if ctl_open:
            r.append(3)
        w = ([master] if to_pty else []) + ([1] if to_out else [])
        try:
            rr, ww, _ = select.select(r, w, [])
        except InterruptedError:
            continue
        if master in rr:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                data = None
            except OSError:  # EIO: the shell exited and the pty closed
                data = b""
            if data == b"":
                break
            if data:
                to_out += data
        if 0 in rr:
            data = os.read(0, 65536)
            if not data:
                hang_up(pid, master)
                return
            to_pty += data
        if 3 in rr:
            data = os.read(3, 4096)
            if not data:
                ctl_open = False
            ctl += data
            while b"\n" in ctl:
                line, ctl = ctl.split(b"\n", 1)
                try:
                    r_, c_ = (int(x) for x in line.split())
                    if r_ > 0 and c_ > 0:
                        set_size(master, r_, c_)
                except ValueError:
                    pass
        if master in ww and to_pty:
            try:
                to_pty = to_pty[os.write(master, to_pty):]
            except BlockingIOError:
                pass
        if 1 in ww and to_out:
            try:
                to_out = to_out[os.write(1, to_out):]
            except BlockingIOError:
                pass
            except BrokenPipeError:
                hang_up(pid, master)
                return

    # Flush what is left of the output, then report the shell's exit status.
    fcntl.fcntl(1, fcntl.F_SETFL, fcntl.fcntl(1, fcntl.F_GETFL) & ~os.O_NONBLOCK)
    try:
        while to_out:
            to_out = to_out[os.write(1, to_out):]
    except OSError:
        pass
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status) & 0xFF)


if __name__ == "__main__":
    main()
