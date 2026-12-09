package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/chenhg5/cc-connect/core"
)

func (a *Agent) readNativeMessages(ctx context.Context, session NativeSession, limit int) ([]core.HistoryEntry, error) {
	var indexErr error
	if session.Provider == codex {
		rows, err := codexIndexedMessages(ctx, session.ID, limit)
		if err == nil && len(rows) > 0 {
			return rows, nil
		}
		indexErr = err
	}
	name := a.workerFor(session.Provider)
	if name == "" {
		return nil, fmt.Errorf("请先配置 %s 阅读适配器", agentLabel(session.Provider))
	}
	worker := a.workers[name]
	opts := maps.Clone(worker.options)
	opts["work_dir"] = session.Directory
	adapter, err := a.factory(worker.provider, opts)
	if err != nil {
		return nil, err
	}
	defer adapter.Stop()
	history, ok := adapter.(core.HistoryProvider)
	if !ok {
		return nil, fmt.Errorf("%s 当前适配器可列出会话，尚未提供原文读取", agentLabel(session.Provider))
	}
	rows, err := history.GetSessionHistory(ctx, session.ID, limit)
	if err != nil {
		return nil, errors.Join(err, indexErr)
	}
	slices.Reverse(rows)
	return rows, nil
}

func codexIndexedMessages(ctx context.Context, id string, limit int) ([]core.HistoryEntry, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := envPath("CODEX_SQLITE_HOME", envPath("CODEX_HOME", filepath.Join(home, ".codex")))
	files, err := filepath.Glob(filepath.Join(dir, "thread_history_*.sqlite"))
	if err != nil {
		return nil, err
	}
	if len(files) == 0 {
		return nil, nil
	}
	file := slices.MaxFunc(files, func(a, b string) int {
		if len(a) != len(b) {
			return len(a) - len(b)
		}
		return strings.Compare(a, b)
	})
	db, err := openReadIndex(file)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SELECT item_type, item_json, COALESCE(created_at_ms,0) FROM thread_items WHERE thread_id=? AND item_type IN ('agentMessage','userMessage') ORDER BY rollout_ordinal DESC LIMIT ?`, id, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []core.HistoryEntry
	for rows.Next() {
		var kind, raw string
		var timestamp int64
		if err := rows.Scan(&kind, &raw, &timestamp); err != nil {
			return nil, err
		}
		var item struct {
			Text    string
			Content []struct{ Type, Text string }
		}
		if json.Unmarshal([]byte(raw), &item) != nil {
			continue
		}
		role := "assistant"
		if kind == "userMessage" {
			role = "user"
			var parts []string
			for _, content := range item.Content {
				if content.Type == "text" && content.Text != "" {
					parts = append(parts, content.Text)
				}
			}
			item.Text = strings.Join(parts, "\n")
		}
		if item.Text != "" {
			result = append(result, core.HistoryEntry{Role: role, Content: item.Text, Timestamp: time.UnixMilli(timestamp)})
		}
	}
	return result, rows.Err()
}
