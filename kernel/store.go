// Package kernel owns durable collaboration intent independently of chat providers.
package kernel

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	_ "modernc.org/sqlite"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var ErrConflict = errors.New("stale or conflicting operation")

type TaskSpec struct {
	ID        string   `json:"id"`
	Prompt    string   `json:"prompt"`
	Backend   string   `json:"backend"`
	DependsOn []string `json:"dependsOn,omitempty"`
}
type Plan struct {
	Objective string     `json:"objective"`
	Tasks     []TaskSpec `json:"tasks"`
}
type Task struct{ RunID, ID, Prompt, Backend, State, Result string }
type Dispatch struct {
	AttemptID, RunID, TaskID, Backend, Prompt string
	Fence                                     int64
}
type Store struct{ db *sql.DB }

func Open(path string) (*Store, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("database path must be absolute")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", filepath.ToSlash(path))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS kernel_schema(version INTEGER PRIMARY KEY);
 INSERT OR IGNORE INTO kernel_schema VALUES(1);
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, objective TEXT NOT NULL, created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY, body TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id));
 CREATE TABLE IF NOT EXISTS tasks(run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, prompt TEXT NOT NULL, backend TEXT NOT NULL, state TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', PRIMARY KEY(run_id,id));
 CREATE TABLE IF NOT EXISTS dependencies(run_id TEXT NOT NULL, task_id TEXT NOT NULL, dependency TEXT NOT NULL, PRIMARY KEY(run_id,task_id,dependency), FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,id), FOREIGN KEY(run_id,dependency) REFERENCES tasks(run_id,id));
 CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_id TEXT NOT NULL,state TEXT NOT NULL,fence INTEGER NOT NULL, deadline INTEGER NOT NULL, FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,id));
 CREATE TABLE IF NOT EXISTS outbox(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id), state TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,task_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL,at INTEGER NOT NULL);`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db}, nil
}
func (s *Store) Close() error { return s.db.Close() }
func id() string {
	var b [16]byte
	if _, e := rand.Read(b[:]); e != nil {
		panic(e)
	}
	return hex.EncodeToString(b[:])
}
func validate(p Plan) error {
	if strings.TrimSpace(p.Objective) == "" || len(p.Tasks) == 0 {
		return fmt.Errorf("objective and tasks required")
	}
	all := map[string]TaskSpec{}
	for _, t := range p.Tasks {
		if t.ID == "" || strings.TrimSpace(t.Prompt) == "" || t.Backend == "" {
			return fmt.Errorf("task id, prompt and backend required")
		}
		if _, ok := all[t.ID]; ok {
			return fmt.Errorf("duplicate task %s", t.ID)
		}
		all[t.ID] = t
	}
	color := map[string]int{}
	var visit func(string) error
	visit = func(k string) error {
		t, ok := all[k]
		if !ok {
			return fmt.Errorf("missing dependency %s", k)
		}
		if color[k] == 1 {
			return fmt.Errorf("cyclic dependency at %s", k)
		}
		if color[k] == 2 {
			return nil
		}
		color[k] = 1
		seen := map[string]bool{}
		for _, d := range t.DependsOn {
			if seen[d] {
				return fmt.Errorf("duplicate dependency")
			}
			seen[d] = true
			if e := visit(d); e != nil {
				return e
			}
		}
		color[k] = 2
		return nil
	}
	for k := range all {
		if e := visit(k); e != nil {
			return e
		}
	}
	return nil
}
func event(ctx context.Context, tx *sql.Tx, run, task, kind, body string) error {
	_, e := tx.ExecContext(ctx, `INSERT INTO events(run_id,task_id,kind,body,at) VALUES(?,?,?,?,?)`, run, task, kind, body, time.Now().UnixMilli())
	return e
}

// Submit atomically commits a complete DAG and command receipt. Reused keys must have identical bodies.
func (s *Store) Submit(ctx context.Context, key string, p Plan) (string, error) {
	if key == "" {
		return "", fmt.Errorf("idempotency key required")
	}
	if e := validate(p); e != nil {
		return "", e
	}
	body, e := json.Marshal(p)
	if e != nil {
		return "", e
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return "", e
	}
	defer tx.Rollback()
	var old, run string
	e = tx.QueryRowContext(ctx, `SELECT body,run_id FROM commands WHERE key=?`, key).Scan(&old, &run)
	if e == nil {
		if old != string(body) {
			return "", ErrConflict
		}
		return run, nil
	}
	if e != sql.ErrNoRows {
		return "", e
	}
	run = id()
	if _, e = tx.ExecContext(ctx, `INSERT INTO runs VALUES(?,?,?)`, run, p.Objective, time.Now().UnixMilli()); e != nil {
		return "", e
	}
	for _, t := range p.Tasks {
		if _, e = tx.ExecContext(ctx, `INSERT INTO tasks(run_id,id,prompt,backend,state) VALUES(?,?,?,?,'pending')`, run, t.ID, t.Prompt, t.Backend); e != nil {
			return "", e
		}
	}
	for _, t := range p.Tasks {
		for _, d := range t.DependsOn {
			if _, e = tx.ExecContext(ctx, `INSERT INTO dependencies VALUES(?,?,?)`, run, t.ID, d); e != nil {
				return "", e
			}
		}
	}
	if _, e = tx.ExecContext(ctx, `INSERT INTO commands VALUES(?,?,?)`, key, string(body), run); e != nil {
		return "", e
	}
	if e = event(ctx, tx, run, "", "run.created", string(body)); e != nil {
		return "", e
	}
	return run, tx.Commit()
}

// Schedule reserves pending tasks and creates outbox effects in one transaction. It does not run a backend.
func (s *Store) Schedule(ctx context.Context, limit int) (int, error) {
	if limit < 1 {
		return 0, fmt.Errorf("positive capacity required")
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback()
	var active int
	if e = tx.QueryRowContext(ctx, `SELECT count(*) FROM tasks WHERE state IN ('starting','running','outcome_unknown')`).Scan(&active); e != nil {
		return 0, e
	}
	slots := limit - active
	if slots <= 0 {
		return 0, nil
	}
	rows, e := tx.QueryContext(ctx, `SELECT t.run_id,t.id FROM tasks t WHERE t.state='pending' AND NOT EXISTS(SELECT 1 FROM dependencies d JOIN tasks p ON p.run_id=d.run_id AND p.id=d.dependency WHERE d.run_id=t.run_id AND d.task_id=t.id AND p.state!='succeeded') ORDER BY t.run_id,t.id LIMIT ?`, slots)
	if e != nil {
		return 0, e
	}
	type pair struct{ run, task string }
	var ready []pair
	for rows.Next() {
		var p pair
		if e = rows.Scan(&p.run, &p.task); e != nil {
			rows.Close()
			return 0, e
		}
		ready = append(ready, p)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return 0, e
	}
	for _, p := range ready {
		a := id()
		if _, e = tx.ExecContext(ctx, `INSERT INTO attempts VALUES(?,?,?,'queued',0,0)`, a, p.run, p.task); e != nil {
			return 0, e
		}
		if _, e = tx.ExecContext(ctx, `INSERT INTO outbox VALUES(?,'pending')`, a); e != nil {
			return 0, e
		}
		if _, e = tx.ExecContext(ctx, `UPDATE tasks SET state='starting' WHERE run_id=? AND id=?`, p.run, p.task); e != nil {
			return 0, e
		}
		if e = event(ctx, tx, p.run, p.task, "attempt.queued", a); e != nil {
			return 0, e
		}
	}
	return len(ready), tx.Commit()
}

// Claim commits intent before external I/O. Expired claims are never blindly replayed.
func (s *Store) Claim(ctx context.Context, lease time.Duration) (*Dispatch, error) {
	if lease <= 0 {
		return nil, fmt.Errorf("positive lease required")
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback()
	d := &Dispatch{}
	e = tx.QueryRowContext(ctx, `SELECT a.id,a.run_id,a.task_id,t.backend,t.prompt,a.fence FROM outbox o JOIN attempts a ON a.id=o.attempt_id JOIN tasks t ON t.run_id=a.run_id AND t.id=a.task_id WHERE o.state='pending' ORDER BY a.id LIMIT 1`).Scan(&d.AttemptID, &d.RunID, &d.TaskID, &d.Backend, &d.Prompt, &d.Fence)
	if e == sql.ErrNoRows {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	d.Fence++
	if _, e = tx.ExecContext(ctx, `UPDATE attempts SET state='running',fence=?,deadline=? WHERE id=?`, d.Fence, time.Now().Add(lease).UnixMilli(), d.AttemptID); e != nil {
		return nil, e
	}
	if _, e = tx.ExecContext(ctx, `UPDATE outbox SET state='claimed' WHERE attempt_id=?`, d.AttemptID); e != nil {
		return nil, e
	}
	if _, e = tx.ExecContext(ctx, `UPDATE tasks SET state='running' WHERE run_id=? AND id=?`, d.RunID, d.TaskID); e != nil {
		return nil, e
	}
	if e = event(ctx, tx, d.RunID, d.TaskID, "attempt.claimed", d.AttemptID); e != nil {
		return nil, e
	}
	return d, tx.Commit()
}

// Finish fences late completions. Repeating the exact terminal result is idempotent.
func (s *Store) Finish(ctx context.Context, d Dispatch, state, result string) error {
	if state != "succeeded" && state != "failed" {
		return fmt.Errorf("invalid terminal state")
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	var current, prior string
	var fence int64
	e = tx.QueryRowContext(ctx, `SELECT a.state,a.fence,t.result FROM attempts a JOIN tasks t ON t.run_id=a.run_id AND t.id=a.task_id WHERE a.id=? AND a.run_id=? AND a.task_id=?`, d.AttemptID, d.RunID, d.TaskID).Scan(&current, &fence, &prior)
	if e != nil {
		return e
	}
	if fence != d.Fence {
		return ErrConflict
	}
	if current == state && prior == result {
		return nil
	}
	if current != "running" {
		return ErrConflict
	}
	if _, e = tx.ExecContext(ctx, `UPDATE attempts SET state=?,deadline=0 WHERE id=?`, state, d.AttemptID); e != nil {
		return e
	}
	if _, e = tx.ExecContext(ctx, `UPDATE tasks SET state=?,result=? WHERE run_id=? AND id=?`, state, result, d.RunID, d.TaskID); e != nil {
		return e
	}
	if _, e = tx.ExecContext(ctx, `UPDATE outbox SET state='done' WHERE attempt_id=?`, d.AttemptID); e != nil {
		return e
	}
	if e = event(ctx, tx, d.RunID, d.TaskID, "attempt."+state, result); e != nil {
		return e
	}
	return tx.Commit()
}

// RecoverExpired conservatively fences uncertain external effects instead of executing them twice.
func (s *Store) RecoverExpired(ctx context.Context, now time.Time) (int, error) {
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback()
	rows, e := tx.QueryContext(ctx, `SELECT id,run_id,task_id FROM attempts WHERE state='running' AND deadline<=?`, now.UnixMilli())
	if e != nil {
		return 0, e
	}
	type item struct{ id, run, task string }
	var items []item
	for rows.Next() {
		var x item
		if e = rows.Scan(&x.id, &x.run, &x.task); e != nil {
			rows.Close()
			return 0, e
		}
		items = append(items, x)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return 0, e
	}
	for _, x := range items {
		if _, e = tx.ExecContext(ctx, `UPDATE attempts SET state='outcome_unknown',fence=fence+1 WHERE id=?`, x.id); e != nil {
			return 0, e
		}
		if _, e = tx.ExecContext(ctx, `UPDATE tasks SET state='outcome_unknown' WHERE run_id=? AND id=?`, x.run, x.task); e != nil {
			return 0, e
		}
		if _, e = tx.ExecContext(ctx, `UPDATE outbox SET state='uncertain' WHERE attempt_id=?`, x.id); e != nil {
			return 0, e
		}
		if e = event(ctx, tx, x.run, x.task, "attempt.outcome_unknown", x.id); e != nil {
			return 0, e
		}
	}
	return len(items), tx.Commit()
}
func (s *Store) Tasks(ctx context.Context, run string) ([]Task, error) {
	rows, e := s.db.QueryContext(ctx, `SELECT run_id,id,prompt,backend,state,result FROM tasks WHERE run_id=? ORDER BY id`, run)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Task{}
	for rows.Next() {
		var t Task
		if e = rows.Scan(&t.RunID, &t.ID, &t.Prompt, &t.Backend, &t.State, &t.Result); e != nil {
			return nil, e
		}
		out = append(out, t)
	}
	return out, rows.Err()
}
