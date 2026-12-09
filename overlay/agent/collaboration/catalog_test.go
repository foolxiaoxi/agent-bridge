package collaboration

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/chenhg5/cc-connect/core"
)

func TestCollaborationDiscoversNativeProjectsAndImportsSession(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, "claude")
	if err := os.Mkdir(claudeHome, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", claudeHome)
	t.Setenv("CODEX_HOME", filepath.Join(home, "codex"))
	t.Setenv("CODEX_SQLITE_HOME", "")
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(home, "pi"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "xdg"))
	one, two := t.TempDir(), t.TempDir()
	file, err := os.Create(filepath.Join(claudeHome, "history.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	encoder := json.NewEncoder(file)
	for _, record := range []map[string]any{
		{"sessionId": "first", "display": "first title", "project": one, "timestamp": 1},
		{"sessionId": "first", "display": "duplicate", "project": one, "timestamp": 2},
		{"sessionId": "second", "display": "second project", "project": two, "timestamp": 3},
	} {
		if err := encoder.Encode(record); err != nil {
			t.Fatal(err)
		}
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	catalog := scanNativeHistory(context.Background(), home)
	if len(catalog.Issues) != 0 || len(catalog.Sessions) != 2 || catalog.Sessions[0].ID != "second" || catalog.Sessions[1].Title != "first title" {
		t.Fatalf("unexpected history: %+v", catalog)
	}
	if withinRoots(two, []string{one}) {
		t.Fatal("unapproved workspace is visible")
	}
	base, err := newAgent(map[string]any{"work_dir": one, "cc_data_dir": home, "cc_project": "test"})
	if err != nil {
		t.Fatal(err)
	}
	a := base.(*Agent)
	defer a.Stop()
	a.historyRoots = []string{two}
	active, err := a.StartSession(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	s := active.(*session)
	if err := s.importNative("claude:second", catalog.Sessions); err != nil {
		t.Fatal(err)
	}
	nextEvent(t, active, core.EventResult)
	if err := active.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := a.StartSession(context.Background(), active.CurrentSessionID())
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if task := reopened.(*session).task; task.native[claude] != "second" || task.directory != two {
		t.Fatalf("native session association was not saved: %+v", task)
	}
}

func TestCollaborationSupportsConfiguredAdapters(t *testing.T) {
	core.RegisterAgent("test-acp", func(map[string]any) (core.Agent, error) { return nil, nil })
	workers, err := configureWorkers(map[string]any{"workers": map[string]any{"deepseek": map[string]any{"type": "test-acp"}}}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	name, prompt, handoff := routePrompt("交给 deepseek: 复核测试", codex, workers)
	if name != "deepseek" || prompt != "复核测试" || !handoff || workers[name].provider != "test-acp" {
		t.Fatalf("wrong configured route: %q %q %v", name, prompt, handoff)
	}
}
