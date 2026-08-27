// Command hubctl is a one-connection WebSocket client for exercising hubd by
// hand.
//
// It exists because `websocat` is not installed on the development machine and
// `wscat` would mean a node dependency for a Go service — but mostly because the
// things worth checking here are protocol-level and a generic client cannot show
// them: which CLOSE CODE the hub answered an unauthenticated upgrade with, and
// which frames arrive in which order on a join. Both are printed verbatim.
//
//	hubctl -token "$TOKEN" -workspace "$WS"                 # connect, join, listen
//	hubctl -token bad -expect-close                         # print the close code
//	hubctl -token "$TOKEN" -workspace "$WS" \
//	       -send cursor:update -payload '{"path":"a.ts","position":{"line":1,"column":2}}'
//	hubctl -token "$TOKEN" -workspace "$WS" -script steps.txt
//
// A -script file is one frame per line, `<delay-ms> <event> <json payload>`,
// with blank lines and `#` comments ignored. It exists because a lock is held by
// a CONNECTION, so "open a.ts, then open b.ts and watch the lock move" cannot be
// two invocations — they would be two connections and two different holders.
//
// Every frame is printed as `>` (sent) or `<` (received) with a millisecond
// timestamp, so two instances run side by side show fan-out ordering directly.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/coder/websocket"

	"vessel/apps/hub/internal/contract"
)

func main() {
	var (
		addr        = flag.String("url", "ws://127.0.0.1:4100/ws", "hub websocket url")
		token       = flag.String("token", "", "access token")
		viaProtocol = flag.Bool("subprotocol", false, "present the token as Sec-WebSocket-Protocol: bearer, <token> instead of ?token=")
		workspace   = flag.String("workspace", "", "workspace id to join; empty = connect only")
		sendEvent   = flag.String("send", "", "client event to send after joining")
		payload     = flag.String("payload", "{}", "JSON payload for -send")
		script      = flag.String("script", "", "file of `<delay-ms> <event> <json>` lines to send in order")
		sendAfter   = flag.Duration("send-after", 500*time.Millisecond, "delay before -send")
		leaveAfter  = flag.Duration("leave-after", 0, "send workspace:leave after this long; 0 = never")
		duration    = flag.Duration("for", 5*time.Second, "how long to stay connected")
		label       = flag.String("label", "", "prefix every line, so two clients are distinguishable")
	)
	flag.Parse()

	if err := run(*addr, *token, *workspace, *sendEvent, *payload, *label, *script,
		*viaProtocol, *sendAfter, *leaveAfter, *duration); err != nil {
		fmt.Fprintf(os.Stderr, "%shubctl: %v\n", prefix(*label), err)
		os.Exit(1)
	}
}

func prefix(label string) string {
	if label == "" {
		return ""
	}
	return "[" + label + "] "
}

func run(addr, token, workspace, sendEvent, payload, label, script string,
	viaProtocol bool, sendAfter, leaveAfter, duration time.Duration) error {

	p := prefix(label)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, duration)
	defer cancel()

	opts := &websocket.DialOptions{}
	url := addr
	if token != "" {
		if viaProtocol {
			// The token rides as the SECOND subprotocol. The server selects
			// `bearer` and never echoes the token back.
			opts.Subprotocols = []string{"bearer", token}
		} else {
			sep := "?"
			if strings.Contains(url, "?") {
				sep = "&"
			}
			url += sep + "token=" + token
		}
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 10*time.Second)
	conn, _, err := websocket.Dial(dialCtx, url, opts)
	dialCancel()
	if err != nil {
		return fmt.Errorf("dial: %w", err)
	}
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(1 << 20)
	fmt.Printf("%s%s connected subprotocol=%q\n", p, stamp(), conn.Subprotocol())

	if workspace != "" {
		if err := send(ctx, conn, p, contract.ClientWorkspaceJoin,
			json.RawMessage(fmt.Sprintf(`{"workspaceId":%q}`, workspace))); err != nil {
			return err
		}
	}

	if sendEvent != "" {
		go func() {
			select {
			case <-ctx.Done():
				return
			case <-time.After(sendAfter):
			}
			if err := send(ctx, conn, p, sendEvent, json.RawMessage(payload)); err != nil {
				fmt.Fprintf(os.Stderr, "%ssend: %v\n", p, err)
			}
		}()
	}

	if script != "" {
		steps, err := readScript(script)
		if err != nil {
			return err
		}
		go func() {
			for _, st := range steps {
				select {
				case <-ctx.Done():
					return
				case <-time.After(st.delay):
				}
				if err := send(ctx, conn, p, st.event, json.RawMessage(st.payload)); err != nil {
					fmt.Fprintf(os.Stderr, "%sscript: %v\n", p, err)
					return
				}
			}
		}()
	}

	if leaveAfter > 0 && workspace != "" {
		go func() {
			select {
			case <-ctx.Done():
				return
			case <-time.After(leaveAfter):
			}
			_ = send(ctx, conn, p, contract.ClientWorkspaceLeave,
				json.RawMessage(fmt.Sprintf(`{"workspaceId":%q}`, workspace)))
		}()
	}

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			// THE POINT OF THIS TOOL. A close code is the hub's answer to a
			// rejected connection, and it is the thing worth seeing.
			if code := websocket.CloseStatus(err); code != -1 {
				fmt.Printf("%s%s closed code=%d\n", p, stamp(), int(code))
				return nil
			}
			if ctx.Err() != nil {
				fmt.Printf("%s%s done\n", p, stamp())
				_ = conn.Close(websocket.StatusNormalClosure, "bye")
				return nil
			}
			return fmt.Errorf("read: %w", err)
		}
		fmt.Printf("%s%s < %s\n", p, stamp(), string(data))
	}
}

// step is one line of a -script file.
type step struct {
	delay   time.Duration
	event   string
	payload string
}

// readScript parses `<delay-ms> <event> <json payload>` lines. The delay is
// measured from the PREVIOUS step, not from the connection, so a sequence reads
// as "then, 200ms later" rather than as a set of absolute offsets that have to
// be recomputed whenever a step is inserted.
func readScript(path string) ([]step, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("script: %w", err)
	}
	var steps []step
	for n, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.SplitN(line, " ", 3)
		if len(fields) < 2 {
			return nil, fmt.Errorf("script line %d: want `<delay-ms> <event> <json>`", n+1)
		}
		ms, err := strconv.Atoi(fields[0])
		if err != nil {
			return nil, fmt.Errorf("script line %d: %q is not a delay in milliseconds", n+1, fields[0])
		}
		body := "{}"
		if len(fields) == 3 {
			body = fields[2]
		}
		steps = append(steps, step{delay: time.Duration(ms) * time.Millisecond, event: fields[1], payload: body})
	}
	return steps, nil
}

func send(ctx context.Context, conn *websocket.Conn, p, event string, payload json.RawMessage) error {
	frame, err := json.Marshal(struct {
		V       int             `json:"v"`
		Event   string          `json:"event"`
		Payload json.RawMessage `json:"payload"`
		TS      int64           `json:"ts"`
	}{contract.ContractVersion, event, payload, time.Now().UnixMilli()})
	if err != nil {
		return err
	}
	fmt.Printf("%s%s > %s\n", p, stamp(), string(frame))
	writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(writeCtx, websocket.MessageText, frame)
}

func stamp() string { return time.Now().Format("15:04:05.000") }
