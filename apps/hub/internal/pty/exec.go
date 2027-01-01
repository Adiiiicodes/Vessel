package pty

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	creack "github.com/creack/pty"

	"vessel/apps/hub/internal/fs"
)

// execBackend is the fallback: `docker exec -it` from the host, under a pty on
// the host so the docker CLI has a terminal to give the container.
//
// WHY A HOST PTY AT ALL. `docker exec -t` REFUSES to run when its own stdin is
// not a terminal ("the input device is not a TTY"), so a hub that simply piped
// stdin would get no tty inside the container — which is precisely the original
// design's defect: it exec'd without one, so there was nothing to resize and every
// full-screen program rendered at 80x24 forever (socket-contract.md's note on
// `terminal:resize`). Allocating a pty on the HOST and handing its slave to the
// docker CLI gives the CLI a terminal, which makes it request one from the
// daemon, which makes the container's process see one.
//
// It also makes RESIZE work with no extra protocol: creack.Setsize on the host
// master makes the kernel send SIGWINCH to the docker CLI, which is already
// watching for it and calls the daemon's resize endpoint. The alternative the
// task sketched — `script -qfec "/bin/bash" /dev/null` under a plain pipe —
// creates the pty INSIDE the container and works, but there is then no way to
// resize it from outside, which trades the one defect this whole feature exists
// to fix for the absence of a dependency.
//
// THE DEPENDENCY IS github.com/creack/pty: one package, no transitive
// dependencies, and the alternative is fifty lines of /dev/ptmx ioctls in this
// file. It is the fifth direct runtime dependency of this module and the first
// one added since T065.
type execBackend struct {
	dockerBin string
	log       *slog.Logger
}

func newExecBackend(dockerBin string, log *slog.Logger) *execBackend {
	return &execBackend{dockerBin: dockerBin, log: log}
}

func (b *execBackend) Name() string { return SourceExec }

func (b *execBackend) Open(_ context.Context, spec Spec) (Conn, error) {
	if spec.Target.ContainerID == "" {
		return nil, fs.ErrNoContainer
	}
	shell := spec.Shell
	if shell == "" {
		shell = "/bin/bash"
	}

	// THE MARKER IS HOW THE SHELL GETS KILLED LATER, and it is not decoration.
	// Measured on this deployment: closing the host pty and SIGKILLing the local
	// `docker exec` leaves the shell RUNNING inside the container — the daemon
	// does not tear an exec down when its client stream disappears. Eight
	// terminals opened and closed through this path left eight `bash -l`
	// processes behind. So the remote shell is given a unique argv[0] and Close
	// kills it BY THAT NAME (see killRemote).
	//
	// `bash -c 'exec -a "$1" "$2" -l' <$0> <marker> <shell>`: $0 is a label, $1
	// becomes the new argv[0] and $2 is the shell. `exec -a` is a bashism and
	// /bin/sh in this image is dash, which is why the wrapper is explicitly
	// /bin/bash. The SCRIPT TEXT IS A CONSTANT and the marker and shell are
	// positional parameters — the same rule internal/fs applies to `sh -c 'cat >
	// "$1"'`, and the reason a shell here is not an injection.
	marker, err := newMarker()
	if err != nil {
		return nil, err
	}

	// EVERY ARGUMENT IS AN ARGV ELEMENT. Nothing is interpolated into a shell
	// string here, exactly as in internal/fs — the cwd and the shell are
	// validated (validateCreate) AND passed as separate arguments, because
	// validation and quoting are two defences and this file is the second one.
	//
	// `-u vessel`: uid 1100 owns /app. A root shell in the fallback would create
	// root-owned files in the user's project, which surfaces to them as their own
	// dev server suddenly being unable to write.
	args := []string{
		"exec", "-i", "-t",
		"-u", spec.User,
		"-w", spec.Cwd,
		"-e", "TERM=xterm-256color",
		spec.Target.ContainerID,
		"/bin/bash", "-c", execScript, "vessel-terminal", marker, shell,
	}
	cmd := exec.Command(b.dockerBin, args...)

	// SysProcAttr is left to creack, which sets Setsid, Setctty and Ctty
	// together — the three have to agree, and a partial set here would either be
	// overwritten or make the child fail to acquire the terminal. Setsid means
	// the child is its own session leader with pgid == pid, which is what makes
	// the process-group kill in Close correct.
	ptmx, err := creack.StartWithSize(cmd, &creack.Winsize{
		Cols: uint16(spec.Cols),
		Rows: uint16(spec.Rows),
	})
	if err != nil {
		return nil, fmt.Errorf("docker exec pty: %w", err)
	}

	c := &execConn{
		log:         b.log,
		dockerBin:   b.dockerBin,
		containerID: spec.Target.ContainerID,
		user:        spec.User,
		marker:      marker,
		cmd:         cmd,
		ptmx:        ptmx,
		waitC:       make(chan struct{}),
	}
	go c.reap()
	return c, nil
}

// scrubbedEnvNames is every secret a sandbox container's environment can hold.
//
// WHY THE FALLBACK NEEDS IT. `docker exec` inherits the container's create-time
// env, and that is where the launcher puts the provider key (or gateway token),
// EXA_API_KEY and ASTRA_SERVER_PASSWORD for the agent. The agent's own terminals
// scrub them (packages/astra/src/pty); without the same here, the moment the
// agent is unreachable a user typing `env` reads the platform's keys and the
// password that drives their agent. Docker can only ADD names to an exec's env,
// never remove one, so the names are unset inside the exec's own shell.
//
// NOT ISOLATION, and do not document it as such: this cleans what the shell
// STARTS with. The exec runs as the agent's uid, so /proc/<agent pid>/environ
// (and any other same-uid process's) still prints every name unset here. That
// stays open until the secrets are out of the container or the agent runs
// under its own uid.
//
// ONE LIST PER LANGUAGE: this is the Go copy of EXEC_SCRUBBED_ENV_NAMES in
// apps/api/src/services/sandbox/exec-env.ts. TestScrubbedEnvNamesMatchTheAPIList
// fails when the two differ; add a name to both.
var scrubbedEnvNames = []string{
	"OPENROUTER_API_KEY",
	"DEEPINFRA_API_KEY",
	"EXA_API_KEY",
	"ASTRA_SERVER_PASSWORD",
	"DEEPSEEK_API_KEY",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"MOONSHOT_API_KEY",
	"ASTRA_BROKER_TOKEN",
	"INTERNAL_TOKEN",
	"INTERNAL_SHARED_SECRET",
	"REDIS_URL",
	"POSTGRES_DSN",
	"MINIO_ACCESS_KEY",
	"MINIO_SECRET_KEY",
	"EXPO_TOKEN",
	"NGROK_AUTHTOKEN",
}

// execScript is the constant `bash -c` text: drop the secrets, then become the
// user's shell under the marker name. Built from a fixed list, never from a
// request, so it stays a constant in the sense Open's comment relies on.
var execScript = "unset " + strings.Join(scrubbedEnvNames, " ") + ` 2>/dev/null; exec -a "$1" "$2" -l`

// newMarker mints the argv[0] this terminal's shell will wear. Random rather
// than derived from the terminal id, because the terminal id is chosen by the
// CLIENT and `pkill -f` takes a regular expression: a client that named its
// terminal `.` would otherwise get a pattern that matches every process in the
// container.
func newMarker() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("terminal marker: %w", err)
	}
	return "vessel-term-" + hex.EncodeToString(b[:]), nil
}

type execConn struct {
	log         *slog.Logger
	dockerBin   string
	containerID string
	user        string
	marker      string
	cmd         *exec.Cmd
	ptmx        *os.File

	// buf is read by the single Read caller (Session.read) and by nobody else.
	buf [32 << 10]byte

	writeMu   sync.Mutex
	closeOnce sync.Once

	waitC    chan struct{}
	exitCode int
	signal   string
}

func (c *execConn) Read() (string, error) {
	n, err := c.ptmx.Read(c.buf[:])
	if n > 0 {
		return string(c.buf[:n]), nil
	}
	if err != nil {
		// A pty master whose slave has closed reads EIO on Linux, not EOF. Both
		// mean the same thing here — the other end is gone — and a caller that
		// only handled io.EOF would spin on EIO forever.
		return "", io.EOF
	}
	return "", nil
}

func (c *execConn) Write(_ context.Context, data string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err := c.ptmx.WriteString(data)
	return err
}

func (c *execConn) Resize(_ context.Context, cols, rows int) error {
	return creack.Setsize(c.ptmx, &creack.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

func (c *execConn) Close() error {
	c.closeOnce.Do(func() {
		// Closing the master hangs up the slave, which is what a real terminal
		// closing does and what a shell is written to handle. The kill is the
		// backstop for a docker CLI that does not notice, and it goes to the
		// PROCESS GROUP so a CLI that spawned children takes them with it.
		_ = c.ptmx.Close()
		if c.cmd.Process != nil {
			_ = syscall.Kill(-c.cmd.Process.Pid, syscall.SIGKILL)
			_ = c.cmd.Process.Kill()
		}
		// AND THEN THE PROCESS THAT IS NOT OURS. Everything above is on the
		// HOST; the shell is in the container and survives all of it.
		go c.killRemote()
	})
	return nil
}

// killRemote kills the shell inside the container, by the argv[0] it was given.
//
// It runs as the SAME uid the shell does, which is why it works at all: the
// sandbox is CapDrop=ALL with no-new-privileges, so root cannot signal a
// uid-1100 process in there (T068 measured `docker exec -u root … pkill -STOP`
// answering "Operation not permitted"), but a process signalling its own user's
// processes needs no capability.
//
// Killing the shell closes its controlling tty, and the kernel hangs up
// whatever it left in the foreground process group — so a `sleep 60` started in
// that terminal goes with it rather than becoming an orphan.
func (c *execConn) killRemote() {
	if c.containerID == "" || c.marker == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, c.dockerBin, "exec", "-u", c.user,
		c.containerID, "pkill", "-KILL", "-f", c.marker).CombinedOutput()
	if err != nil {
		// Exit 1 from pkill is "nothing matched", which is the ordinary case
		// when the shell had already exited on its own. Anything else is worth
		// seeing, because it means a leaked shell.
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() == 1 {
			return
		}
		c.log.Warn("could not kill the fallback terminal's shell inside the container",
			"err", err, "output", string(out), "container_id", c.containerID, "marker", c.marker)
	}
}

func (c *execConn) Exit() (int, string) {
	<-c.waitC
	return c.exitCode, c.signal
}

// reap collects the docker CLI's exit status.
//
// THIS PATH KNOWS THE EXIT CODE AND THE AGENT PATH DOES NOT, which is the one
// thing the fallback does better: `docker exec` propagates the remote process's
// exit status as its own, so a shell that ran `exit 7` is a `docker exec` that
// exited 7, with no event stream involved.
func (c *execConn) reap() {
	defer close(c.waitC)
	err := c.cmd.Wait()
	if err == nil {
		c.exitCode = 0
		return
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		c.exitCode = ee.ExitCode()
		if st, ok := ee.Sys().(syscall.WaitStatus); ok && st.Signaled() {
			// A signalled exit is exitCode -1 plus the signal NAME, per the
			// contract. syscall.Signal.String() is prose ("killed", "hangup"),
			// which is not a signal name any client would match on.
			c.exitCode = -1
			c.signal = signalName(st.Signal())
		}
		return
	}
	c.log.Debug("docker exec wait failed", "err", err)
	c.exitCode = -1
}

// signalName renders a signal the way the contract's `terminal:exit.signal`
// does: the constant's name, not the kernel's description of it.
func signalName(sig syscall.Signal) string {
	switch sig {
	case syscall.SIGHUP:
		return "SIGHUP"
	case syscall.SIGINT:
		return "SIGINT"
	case syscall.SIGQUIT:
		return "SIGQUIT"
	case syscall.SIGKILL:
		return "SIGKILL"
	case syscall.SIGTERM:
		return "SIGTERM"
	case syscall.SIGPIPE:
		return "SIGPIPE"
	default:
		return fmt.Sprintf("SIG%d", int(sig))
	}
}
