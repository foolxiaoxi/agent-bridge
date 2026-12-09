package collaboration

import (
	"context"
	"database/sql"
	"path/filepath"
	"time"

	"github.com/chenhg5/cc-connect/core"
	_ "modernc.org/sqlite"
)

type entry struct {
	actor, kind, text string
	at                time.Time
}

type task struct {
	id, directory, selected string
	lastActor, lastAnswer   string
	native                  map[string]string
}

func openStore(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", filepath.ToSlash(path))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`PRAGMA busy_timeout = 5000;
		CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, directory TEXT NOT NULL, selected TEXT NOT NULL, updated INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '');
		CREATE TABLE IF NOT EXISTS native_sessions (task_id TEXT NOT NULL, agent TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (task_id,agent));
		CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
		CREATE INDEX IF NOT EXISTS events_by_task ON events(task_id,seq);`)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func (a *Agent) loadTask(id string) (*task, error) {
	t := &task{id: id, native: make(map[string]string)}
	if err := a.db.QueryRow(`SELECT directory, selected FROM tasks WHERE id=?`, id).Scan(&t.directory, &t.selected); err != nil {
		return nil, err
	}
	if err := a.db.QueryRow(`SELECT actor, body FROM events WHERE task_id=? AND kind='result' ORDER BY seq DESC LIMIT 1`, id).Scan(&t.lastActor, &t.lastAnswer); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	rows, err := a.db.Query(`SELECT agent, session_id FROM native_sessions WHERE task_id=?`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var agent, nativeID string
		if err := rows.Scan(&agent, &nativeID); err != nil {
			return nil, err
		}
		t.native[agent] = nativeID
	}
	return t, rows.Err()
}

func (a *Agent) addEntry(id, actor, kind, body string) error {
	_, err := a.db.Exec(`INSERT INTO events(task_id,actor,kind,body,at) VALUES(?,?,?,?,?)`, id, actor, kind, body, time.Now().UnixMilli())
	return err
}

func (a *Agent) recordInput(id, selected, command, title string) error {
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if _, err := tx.Exec(`UPDATE tasks SET selected=?, updated=?, title=CASE WHEN title='' THEN ? ELSE title END WHERE id=?`, selected, now, title, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO events(task_id,actor,kind,body,at) VALUES(?,'你','输入',?,?)`, id, command, now); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *Agent) attachNative(taskID, worker string, prior NativeSession) error {
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if _, err := tx.Exec(`UPDATE tasks SET directory=?,selected=?,title=?,updated=? WHERE id=?`, prior.Directory, worker, trimRunes(prior.Title, 80), now, taskID); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO native_sessions(task_id,agent,session_id) VALUES(?,?,?)`, taskID, worker, prior.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO events(task_id,actor,kind,body,at) VALUES(?,'你','恢复',?,?)`, taskID, prior.Provider+":"+prior.ID, now); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *Agent) entries(id string, limit, offset int) ([]entry, error) {
	rows, err := a.db.Query(`SELECT actor, kind, body, at FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ? OFFSET ?`, id, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []entry
	for rows.Next() {
		var e entry
		var ms int64
		if err := rows.Scan(&e.actor, &e.kind, &e.text, &ms); err != nil {
			return nil, err
		}
		e.at = time.UnixMilli(ms)
		result = append(result, e)
	}
	return result, rows.Err()
}

func (a *Agent) ListSessions(ctx context.Context) ([]core.AgentSessionInfo, error) {
	roots := append(append([]string(nil), a.historyRoots...), a.GetWorkDir())
	rows, err := a.db.QueryContext(ctx, `SELECT id,title,updated,directory,(SELECT COUNT(*) FROM events WHERE task_id=tasks.id) FROM tasks ORDER BY updated DESC,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []core.AgentSessionInfo
	for rows.Next() {
		var s core.AgentSessionInfo
		var ms int64
		var directory string
		if err := rows.Scan(&s.ID, &s.Summary, &ms, &directory, &s.MessageCount); err != nil {
			return nil, err
		}
		if !withinRoots(directory, roots) {
			continue
		}
		s.ModifiedAt = time.UnixMilli(ms)
		result = append(result, s)
	}
	return result, rows.Err()
}

func (a *Agent) GetSessionHistory(_ context.Context, id string, limit int) ([]core.HistoryEntry, error) {
	entries, err := a.entries(id, limit, 0)
	if err != nil {
		return nil, err
	}
	result := make([]core.HistoryEntry, 0, len(entries))
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		role := "assistant"
		if e.actor == "你" {
			role = "user"
		}
		result = append(result, core.HistoryEntry{Role: role, Content: "[" + e.actor + " · " + eventLabel(e.kind) + "] " + e.text, Timestamp: e.at})
	}
	return result, nil
}
