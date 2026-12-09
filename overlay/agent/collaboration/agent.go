package collaboration

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/chenhg5/cc-connect/core"
	"github.com/google/uuid"
)

const (
	codex  = "codex"
	claude = "claude"
)

type Agent struct {
	db           *sql.DB
	workers      map[string]workerConfig
	factory      func(string, map[string]any) (core.Agent, error)
	defaultAgent string
	historyRoots []string
	mu           sync.Mutex
	dir          string
	active       map[string]bool
}

type workerConfig struct {
	provider string
	options  map[string]any
}

var workerName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

func init() {
	core.RegisterAgent("collaboration", newAgent)
}

func newAgent(opts map[string]any) (core.Agent, error) {
	directory, _ := opts["work_dir"].(string)
	dataDir, _ := opts["cc_data_dir"].(string)
	project, _ := opts["cc_project"].(string)
	if directory == "" || dataDir == "" {
		return nil, fmt.Errorf("collaboration requires work_dir and data_dir")
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, fmt.Errorf("create collaboration data directory: %w", err)
	}
	workers, err := configureWorkers(opts, dataDir)
	if err != nil {
		return nil, err
	}
	defaultAgent, _ := opts["default_agent"].(string)
	if defaultAgent == "" {
		defaultAgent = codex
	}
	if _, ok := workers[defaultAgent]; !ok {
		return nil, fmt.Errorf("default_agent %q is not configured", defaultAgent)
	}
	var roots []string
	for _, root := range stringOptions(opts["history_roots"]) {
		canonical, err := filepath.EvalSymlinks(root)
		if !filepath.IsAbs(root) || err != nil {
			return nil, fmt.Errorf("history_roots must contain existing absolute paths: %q", root)
		}
		roots = append(roots, canonical)
	}
	projectHash := sha256.Sum256([]byte(project))
	db, err := openStore(filepath.Join(dataDir, fmt.Sprintf("collaboration-%x.sqlite", projectHash[:8])))
	if err != nil {
		return nil, fmt.Errorf("open collaboration history: %w", err)
	}
	a := &Agent{db: db, workers: workers, defaultAgent: defaultAgent, historyRoots: roots, factory: core.CreateAgent, active: make(map[string]bool)}
	a.SetWorkDir(directory)
	return a, nil
}

func configureWorkers(opts map[string]any, dataDir string) (map[string]workerConfig, error) {
	workers := make(map[string]workerConfig)
	configured, _ := opts["workers"].(map[string]any)
	if configured == nil {
		configured = map[string]any{codex: opts[codex], claude: opts[claude]}
	}
	registered := core.ListRegisteredAgents()
	for name, raw := range configured {
		if !workerName.MatchString(name) {
			return nil, fmt.Errorf("invalid worker name %q", name)
		}
		worker, ok := raw.(map[string]any)
		if raw != nil && !ok {
			return nil, fmt.Errorf("worker %q must be a table", name)
		}
		worker = maps.Clone(worker)
		if worker == nil {
			worker = make(map[string]any)
		}
		provider, _ := worker["type"].(string)
		if provider == "" {
			provider = name
		}
		if provider == claude {
			provider = "claudecode"
		}
		if provider == "collaboration" || (!slices.Contains(registered, provider) && provider != codex && provider != "claudecode") {
			return nil, fmt.Errorf("worker %q uses unavailable adapter %q", name, provider)
		}
		worker["cc_data_dir"] = dataDir
		switch provider {
		case codex:
			worker["backend"] = "app_server"
			worker["mode"] = "suggest"
		case "claudecode":
			worker["mode"] = "default"
		}
		workers[name] = workerConfig{provider: provider, options: worker}
	}
	return workers, nil
}

func stringOptions(raw any) []string {
	if values, ok := raw.([]string); ok {
		return values
	}
	values, _ := raw.([]any)
	var result []string
	for _, value := range values {
		if text, ok := value.(string); ok {
			result = append(result, text)
		}
	}
	return result
}

func (a *Agent) Name() string { return "collaboration" }
func (a *Agent) Stop() error  { return a.db.Close() }

func (a *Agent) GetWorkDir() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.dir
}

func (a *Agent) SetWorkDir(dir string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if abs, err := filepath.Abs(dir); err == nil {
		dir = abs
	}
	a.dir = filepath.Clean(dir)
}

func (a *Agent) StartSession(ctx context.Context, id string) (core.AgentSession, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if id == "" || id == core.ContinueSession {
		id = uuid.NewString()
		if _, err := a.db.Exec(`INSERT INTO tasks(id,directory,selected,updated) VALUES(?,?,?,?)`, id, a.dir, a.defaultAgent, time.Now().UnixMilli()); err != nil {
			return nil, fmt.Errorf("create collaboration task: %w", err)
		}
	}
	if a.active[id] {
		return nil, fmt.Errorf("collaboration task already attached")
	}
	t, err := a.loadTask(id)
	if err != nil {
		return nil, fmt.Errorf("load collaboration task: %w", err)
	}
	if !withinRoots(t.directory, append(slices.Clone(a.historyRoots), a.dir)) {
		return nil, fmt.Errorf("task directory is outside the configured workspace")
	}
	ctx, cancel := context.WithCancel(ctx)
	s := &session{owner: a, task: t, ctx: ctx, cancel: cancel, events: make(chan core.Event, 128)}
	a.active[id] = true
	return s, nil
}

func (a *Agent) startWorker(ctx context.Context, name, dir, id string) (core.AgentSession, error) {
	definition, ok := a.workers[name]
	if !ok {
		return nil, fmt.Errorf("worker %q is not enabled", name)
	}
	opts := maps.Clone(definition.options)
	opts["work_dir"] = dir
	workerEnv, _ := opts["env"].(map[string]any)
	workerEnv = maps.Clone(workerEnv)
	if workerEnv == nil {
		workerEnv = make(map[string]any)
	}
	for _, variable := range os.Environ() {
		key, _, _ := strings.Cut(variable, "=")
		if strings.HasPrefix(strings.ToUpper(key), "AGENT_BRIDGE_") {
			workerEnv[key] = ""
		}
	}
	opts["env"] = workerEnv
	worker, err := a.factory(definition.provider, opts)
	if err != nil {
		return nil, err
	}
	return worker.StartSession(ctx, id)
}
