package collaboration

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/chenhg5/cc-connect/core"
)

type workerStub struct {
	provider string
	resumeID string
	stream   chan core.Event
	prompt   string
}

func (w *workerStub) Name() string                                                  { return w.provider }
func (w *workerStub) ListSessions(context.Context) ([]core.AgentSessionInfo, error) { return nil, nil }
func (w *workerStub) StartSession(_ context.Context, id string) (core.AgentSession, error) {
	w.resumeID = id
	return w, nil
}
func (w *workerStub) Stop() error               { return nil }
func (w *workerStub) Alive() bool               { return true }
func (w *workerStub) Close() error              { return nil }
func (w *workerStub) CurrentSessionID() string  { return w.provider + "-native" }
func (w *workerStub) Events() <-chan core.Event { return w.stream }
func (w *workerStub) Send(prompt, _ string, _ []core.ImageAttachment, _ []core.FileAttachment) error {
	w.prompt = prompt
	w.stream <- core.Event{Type: core.EventPermissionRequest, ToolName: "AskUserQuestion", RequestID: "question", Questions: []core.UserQuestion{{Question: "继续吗？"}}}
	return nil
}
func (w *workerStub) RespondPermission(id string, decision core.PermissionResult) error {
	w.stream <- core.Event{Type: core.EventResult, Content: w.provider + ": " + decision.Behavior, Done: true}
	return nil
}

func nextEvent(t *testing.T, active core.AgentSession, kind core.EventType) core.Event {
	t.Helper()
	select {
	case event := <-active.Events():
		if event.Type != kind || event.SessionID != active.CurrentSessionID() {
			t.Fatalf("unexpected event: %+v", event)
		}
		return event
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", kind)
		return core.Event{}
	}
}

func TestCollaborationHandoffAndResume(t *testing.T) {
	opts := map[string]any{"work_dir": t.TempDir(), "cc_data_dir": t.TempDir(), "cc_project": "team-test"}
	var workers []*workerStub
	makeAgent := func() *Agent {
		a, err := newAgent(opts)
		if err != nil {
			t.Fatal(err)
		}
		agent := a.(*Agent)
		agent.factory = func(name string, _ map[string]any) (core.Agent, error) {
			worker := &workerStub{provider: name, stream: make(chan core.Event, 8)}
			workers = append(workers, worker)
			return worker, nil
		}
		t.Cleanup(func() { _ = agent.Stop() })
		return agent
	}
	start := func(agent *Agent, id string) core.AgentSession {
		active, err := agent.StartSession(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = active.Close() })
		return active
	}
	turn := func(active core.AgentSession, prompt string) {
		if err := active.Send(prompt, "", nil, nil); err != nil {
			t.Fatal(err)
		}
		request := nextEvent(t, active, core.EventPermissionRequest)
		if err := active.RespondPermission(request.RequestID, core.PermissionResult{Behavior: "allow"}); err != nil {
			t.Fatal(err)
		}
		nextEvent(t, active, core.EventResult)
	}
	firstAgent := makeAgent()
	first := start(firstAgent, "")
	turn(first, "codex: 写一个计划")
	turn(first, "交给 claude: 审查计划")
	if workers[1].provider != "claudecode" || !strings.Contains(workers[1].prompt, "codex: allow") {
		t.Fatalf("handoff did not reach Claude with the previous reply: %+v", workers[1])
	}
	id := first.CurrentSessionID()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	secondAgent := makeAgent()
	second := start(secondAgent, id)
	turn(second, "继续审查")
	if workers[2].resumeID != "claudecode-native" {
		t.Fatalf("Claude native session was not resumed: %s", workers[2].resumeID)
	}
	if err := second.Send("记录", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	if event := nextEvent(t, second, core.EventResult); !strings.Contains(event.Content, "Claude Code") || !strings.Contains(event.Content, "审批") && !strings.Contains(event.Content, "提问") {
		t.Fatalf("timeline does not show actor and human interaction: %s", event.Content)
	}
	if len(workers) != 3 {
		t.Fatal("timeline unexpectedly started a worker")
	}
	secondAgent.SetWorkDir(t.TempDir())
	if sessions, err := secondAgent.ListSessions(context.Background()); err != nil || len(sessions) != 0 {
		t.Fatalf("different workspace exposes existing tasks: %v (%v)", sessions, err)
	}
}
